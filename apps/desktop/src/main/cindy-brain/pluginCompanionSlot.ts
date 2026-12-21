import { randomUUID } from 'node:crypto';
import type { GhostPipeCompanionsChanged } from '../../shared/ghost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import type {
  PluginCompanion, PluginCompanionAnswer, PluginCompanionAvatar, PluginCompanionHistory, PluginCompanionInteractionDetail, PluginCompanionReply,
} from '../../shared/pluginCompanions.js';

export interface PluginCompanionAdapter {
  list(guard: () => void): Promise<PluginCompanion[]>;
  avatar(companionId: string, guard: () => void): Promise<PluginCompanionAvatar>;
  reply(companionId: string, guard: () => void): Promise<PluginCompanionReply | null>;
  history(companionId: string, limit: number, guard: () => void): Promise<PluginCompanionHistory | null>;
  open(companionId: string, interactionRef: string | undefined, guard: () => void): Promise<void>;
  interaction(companionId: string, interactionRef: string, guard: () => void): Promise<PluginCompanionInteractionDetail>;
  answer(companionId: string, interactionRef: string, answer: PluginCompanionAnswer, ctx: { ghostId: string; guard: () => void }): Promise<{ answered: boolean }>;
}

export interface PluginCompanionContext {
  ghostId: string;
  assertAuthorized(): void;
  sharedGuest?: boolean;
}

const COMPANION_ERROR_CODES = new Set(['PERMISSION_DENIED', 'HOST_NOT_READY', 'INVALID_PARAMS', 'TARGET_UNAVAILABLE', 'TASK_BUSY', 'ALLOW_IN_CINDY']);
const MAX_ID_LENGTH = 4096;
const MAX_ANSWER_TEXT = 8000;
const MAX_QUESTIONS = 20;
const HISTORY_LIMIT_MAX = 50, HISTORY_LIMIT_DEFAULT = 20;

const fail = (code: string) => ({ ok: false as const, error: { code, message: code, retryable: false } });
const idParam = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' && value.length <= MAX_ID_LENGTH ? value : null;

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && Array.from(value).length <= max;

export function parsePluginCompanionAnswer(value: unknown): PluginCompanionAnswer | null {
  const answer = value as Record<string, unknown> | null;
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  if (answer.kind === 'permission' || answer.kind === 'plan') {
    if (answer.decision !== 'allow' && answer.decision !== 'deny') return null;
    if (answer.kind === 'permission') return Object.keys(answer).length === 2 ? { kind: 'permission', decision: answer.decision } : null;
    if (answer.feedback !== undefined && (answer.decision !== 'deny' || !isText(answer.feedback, MAX_ANSWER_TEXT))) return null;
    return { kind: 'plan', decision: answer.decision, ...(typeof answer.feedback === 'string' ? { feedback: answer.feedback } : {}) };
  }
  if (answer.kind !== 'question' || !Array.isArray(answer.answers) || !answer.answers.length || answer.answers.length > MAX_QUESTIONS) return null;
  const answers: Array<{ choices: string[]; text?: string }> = [];
  for (const raw of answer.answers) {
    const item = raw as Record<string, unknown> | null;
    if (!item || typeof item !== 'object' || !Array.isArray(item.choices) || item.choices.length > MAX_QUESTIONS) return null;
    if (!item.choices.every(choice => isText(choice, 400))) return null;
    if (item.text !== undefined && !isText(item.text, MAX_ANSWER_TEXT)) return null;
    answers.push({ choices: item.choices as string[], ...(typeof item.text === 'string' ? { text: item.text } : {}) });
  }
  return { kind: 'question', answers };
}

export async function handlePluginCompanionRequest(
  adapter: PluginCompanionAdapter | null,
  hub: CompanionWatchHub | null,
  payload: unknown,
  ctx: PluginCompanionContext,
) {
  if (!adapter || !hub) return fail('HOST_NOT_READY');
  const request = payload as { kind?: unknown; companionId?: unknown; interactionRef?: unknown; subscriptionId?: unknown; answer?: unknown; limit?: unknown } | null;
  try {
    switch (request?.kind) {
      case 'capabilities':
        return { ok: true as const, data: { version: 1 } };
      case 'list': {
        const companions = await adapter.list(ctx.assertAuthorized);
        ctx.assertAuthorized();
        return { ok: true as const, data: { companions, observedAt: Date.now() } };
      }
      case 'avatar': {
        const companionId = idParam(request.companionId);
        if (!companionId) return fail('INVALID_PARAMS');
        const avatar = await adapter.avatar(companionId, ctx.assertAuthorized);
        ctx.assertAuthorized();
        return { ok: true as const, data: avatar };
      }
      case 'reply': {
        const companionId = idParam(request.companionId);
        if (!companionId) return fail('INVALID_PARAMS');
        const reply = await adapter.reply(companionId, ctx.assertAuthorized);
        ctx.assertAuthorized();
        return { ok: true as const, data: { reply } };
      }
      case 'history': {
        const companionId = idParam(request.companionId);
        const limit = request.limit === undefined ? HISTORY_LIMIT_DEFAULT : request.limit;
        if (!companionId || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > HISTORY_LIMIT_MAX) return fail('INVALID_PARAMS');
        const history = await adapter.history(companionId, limit as number, ctx.assertAuthorized);
        ctx.assertAuthorized();
        return { ok: true as const, data: { history } };
      }
      case 'open': {
        const companionId = idParam(request.companionId);
        const ref = request.interactionRef === undefined ? undefined : idParam(request.interactionRef);
        if (!companionId || ref === null) return fail('INVALID_PARAMS');
        await adapter.open(companionId, ref, ctx.assertAuthorized);
        return { ok: true as const, data: { opened: true } };
      }
      case 'interaction': {
        const companionId = idParam(request.companionId);
        const ref = idParam(request.interactionRef);
        if (!companionId || !ref) return fail('INVALID_PARAMS');
        const interaction = await adapter.interaction(companionId, ref, ctx.assertAuthorized);
        ctx.assertAuthorized();
        return { ok: true as const, data: { interaction } };
      }
      case 'answer': {
        const companionId = idParam(request.companionId);
        const ref = idParam(request.interactionRef);
        const answer = parsePluginCompanionAnswer(request.answer);
        if (!companionId || !ref || !answer) return fail('INVALID_PARAMS');
        const result = await adapter.answer(companionId, ref, answer, { ghostId: ctx.ghostId, guard: ctx.assertAuthorized });
        return { ok: true as const, data: result };
      }
      case 'watch':
        return { ok: true as const, data: { subscriptionId: hub.watch(ctx.ghostId, ctx.sharedGuest === true) } };
      case 'unwatch': {
        const subscriptionId = idParam(request.subscriptionId);
        if (!subscriptionId) return fail('INVALID_PARAMS');
        return { ok: true as const, data: { stopped: hub.unwatch(ctx.ghostId, subscriptionId) } };
      }
      default:
        return fail('INVALID_PARAMS');
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.message : '');
    return fail(COMPANION_ERROR_CODES.has(String(code)) ? String(code) : 'HOST_NOT_READY');
  }
}

export const COMPANION_PUSH_INTERVAL_MS = 1000;
export const COMPANION_HEARTBEAT_MS = 5000;

export function createCompanionWatchHub(deps: {
  send(ghostId: string, payload: GhostPipeCompanionsChanged): boolean;
  approved(ghostId: string): boolean;
  ownerScopeKey?: () => string;
  isOwnerBoundaryPending?: () => boolean;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const watchers = new Map<string, { subscriptionId: string; seq: number; sharedGuest?: boolean; ownerScopeKey?: string }>();
  const logicRuntimeStates = new Map<string, GhostRuntimeState>();
  const logicRuntimeGenerations = new Map<string, number>();
  const unacknowledgedGuestEvents = new Map<string, { ownerScopeKey?: string; runtimeGen: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let pendingReason: 'change' | 'heartbeat' | null = null;
  let lastFlush = 0;

  const refresh = () => {
    if (watchers.size && !heartbeat) {
      heartbeat = setInterval(() => queue('heartbeat'), COMPANION_HEARTBEAT_MS);
      heartbeat.unref?.();
    } else if (!watchers.size) {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      if (timer) clearTimeout(timer);
      timer = null;
      pendingReason = null;
    }
  };
  const flush = () => {
    timer = null;
    const reason = pendingReason;
    pendingReason = null;
    lastFlush = now();
    for (const [ghostId, watcher] of watchers) {
      const state = logicRuntimeStates.get(ghostId);
      const runtimeStopped = state === 'off' || state === 'crashed' || state === 'fused';
      const runtimeGen = logicRuntimeGenerations.get(ghostId) ?? 0;
      const delivered = deps.approved(ghostId) && deps.send(ghostId, {
        type: 'companions-changed', subscriptionId: watcher.subscriptionId, seq: ++watcher.seq,
        ...(reason === 'heartbeat' ? { reason } : {}),
      });
      if (delivered && !runtimeStopped && watcher.sharedGuest === true && deps.isOwnerBoundaryPending?.() !== true) {
        unacknowledgedGuestEvents.set(ghostId, {
          ...(watcher.ownerScopeKey !== undefined ? { ownerScopeKey: watcher.ownerScopeKey } : {}),
          runtimeGen,
        });
      }
      if (!delivered) watchers.delete(ghostId);
    }
    refresh();
  };
  const queue = (reason: 'change' | 'heartbeat') => {
    if (!watchers.size) return;
    if (reason === 'change' || pendingReason === null) pendingReason = reason;
    if (timer) return;
    timer = setTimeout(flush, Math.max(0, lastFlush + COMPANION_PUSH_INTERVAL_MS - now()));
    timer.unref?.();
  };

  const hub = {
    watch(ghostId: string, sharedGuest = false): string {
      const existing = watchers.get(ghostId);
      const markGuest = sharedGuest || existing?.sharedGuest === true;
      const ownerScopeKey = markGuest ? deps.ownerScopeKey?.() : undefined;
      const watcher = {
        subscriptionId: randomUUID(),
        seq: 0,
        ...(markGuest ? { sharedGuest: true, ...(ownerScopeKey !== undefined ? { ownerScopeKey } : {}) } : {}),
      };
      watchers.set(ghostId, watcher);
      refresh();
      return watcher.subscriptionId;
    },
    hasPendingSharedGuestWorkFor(ghostId: string): boolean {
      if (deps.isOwnerBoundaryPending?.() === true) return false;
      const currentOwnerScopeKey = deps.ownerScopeKey?.();
      const unacked = unacknowledgedGuestEvents.get(ghostId);
      if (unacked) {
        const currentGen = logicRuntimeGenerations.get(ghostId) ?? 0;
        if (
          unacked.runtimeGen === currentGen &&
          (currentOwnerScopeKey === undefined || unacked.ownerScopeKey === undefined || unacked.ownerScopeKey === currentOwnerScopeKey)
        ) {
          return true;
        }
        unacknowledgedGuestEvents.delete(ghostId);
      }
      const watcher = watchers.get(ghostId);
      if (!watcher?.sharedGuest) return false;
      if (currentOwnerScopeKey !== undefined && watcher.ownerScopeKey !== currentOwnerScopeKey) return false;
      return true;
    },
    onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
      const prev = logicRuntimeStates.get(ghostId);
      logicRuntimeStates.set(ghostId, state);
      if (state === 'off' || state === 'crashed' || state === 'fused') {
        unacknowledgedGuestEvents.delete(ghostId);
        if (watchers.delete(ghostId)) refresh();
        if (prev !== state) {
          logicRuntimeGenerations.set(ghostId, (logicRuntimeGenerations.get(ghostId) ?? 0) + 1);
        }
      } else if (state === 'starting' && (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused')) {
        unacknowledgedGuestEvents.delete(ghostId);
        if (watchers.delete(ghostId)) refresh();
        logicRuntimeGenerations.set(ghostId, (logicRuntimeGenerations.get(ghostId) ?? 0) + 1);
      }
    },
    unwatch(ghostId: string, subscriptionId: string): boolean {
      if (watchers.get(ghostId)?.subscriptionId !== subscriptionId) return false;
      watchers.delete(ghostId);
      refresh();
      return true;
    },
    invalidate(): void {
      queue('change');
    },
    revalidate(): void {
      for (const ghostId of [...watchers.keys()]) if (!deps.approved(ghostId)) watchers.delete(ghostId);
      refresh();
    },
    dispose(): void {
      watchers.clear();
      unacknowledgedGuestEvents.clear();
      logicRuntimeStates.clear();
      logicRuntimeGenerations.clear();
      refresh();
    },
  };
  return hub;
}

export type CompanionWatchHub = ReturnType<typeof createCompanionWatchHub>;
