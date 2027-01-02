import type { InstalledGhost } from '../../shared/ghost.js';
import type { GhostAssistantScreenResult } from './subscriptionGateway.js';

const NON_SUCCESS_DONE_STATUSES = new Set(['failed', 'cancelled', 'interrupted']);

export function isSuccessfulAssistantReplyDoneData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return true;
  const record = data as Record<string, unknown>;
  if (record.is_error === true) return false;
  return typeof record.status !== 'string' || !NON_SUCCESS_DONE_STATUSES.has(record.status);
}

export function hasEnabledAssistantReplyHook(ghosts: readonly Pick<InstalledGhost, 'enabled' | 'manifest'>[]): boolean {
  return ghosts.some((g) => g.enabled && g.manifest.subscribe?.hooks?.includes('will-assistant-message'));
}

export interface AssistantRenderCard {
  ghostId: string;
  ghostName: string;
  html: string;
  height?: number;
}

export interface AssistantReplyHookDeps {
  ownerScope(): string;
  hasHook(): boolean;
  isEligible(sessionId: string): Promise<boolean>;
  screen(sessionId: string, text: string): Promise<GhostAssistantScreenResult>;
  persistRewrite(sessionId: string, clientId: string, text: string): Promise<void>;
  applyRenderCard(sessionId: string, clientId: string, card: AssistantRenderCard): Promise<void>;
  broadcastRewritten(p: {
    sessionId: string;
    clientId: string;
    ghostId: string;
    ghostName: string;
    text: string;
  }): void;
  setPending(sessionId: string, clientId: string, pending: boolean): void;
  isCurrent?(): boolean;
  log?: {
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
}

const hooks = new Set<{ key: string }>();
const reads = new Set<{ key: string; overlapped: boolean }>();

export function observeAssistantReply(owner: string, sessionId: string, clientId: string) {
  const key = JSON.stringify([owner, sessionId, clientId]);
  const read = { key, overlapped: Array.from(hooks).some(hook => hook.key === key) };
  reads.add(read);
  return {
    isSettled: () => !read.overlapped,
    release: () => reads.delete(read),
  };
}

export async function runAssistantReplyHook(
  deps: AssistantReplyHookDeps,
  sessionId: string,
  clientId: string,
  text: string,
): Promise<void> {
  let hook: { key: string } | undefined;
  try {
    if (deps.isCurrent && !deps.isCurrent()) return;
    if (!deps.hasHook()) return;
    if (!text || text.length === 0) return;
    hook = { key: JSON.stringify([deps.ownerScope(), sessionId, clientId]) };
    hooks.add(hook);
    for (const read of reads) {
      if (read.key === hook.key) read.overlapped = true;
    }
    if (!(await deps.isEligible(sessionId))) return;
    if (deps.isCurrent && !deps.isCurrent()) return;

    deps.setPending(sessionId, clientId, true);
    try {
      const result = await deps.screen(sessionId, text);
      if (deps.isCurrent && !deps.isCurrent()) return;
      if (result.action === 'allow') return;
      const rewriteBy = result.action === 'rewrite' ? result : result.rewriteBy;
      if (rewriteBy) {
        await deps.persistRewrite(sessionId, clientId, result.text);
        if (deps.isCurrent && !deps.isCurrent()) return;
        deps.broadcastRewritten({
          sessionId,
          clientId,
          ghostId: rewriteBy.ghostId,
          ghostName: rewriteBy.ghostName,
          text: result.text,
        });
      }
      if (result.action === 'render') {
        if (deps.isCurrent && !deps.isCurrent()) return;
        await deps.applyRenderCard(sessionId, clientId, {
          ghostId: result.ghostId,
          ghostName: result.ghostName,
          html: result.html,
          height: result.height,
        });
      }
    } finally {
      const ownerStillCurrent = deps.isCurrent?.() ?? true;
      if (ownerStillCurrent) {
        deps.setPending(sessionId, clientId, false);
      }
    }
  } catch (err) {
    deps.log?.warn('assistant reply hook failed (fail-open)', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (hook) hooks.delete(hook);
  }
}
