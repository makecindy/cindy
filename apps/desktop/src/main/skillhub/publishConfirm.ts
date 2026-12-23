import { randomUUID } from 'node:crypto';
import { parseSkillAudience } from '../../shared/skillhubAudience.js';

import {
  acceptedSkillPublishDecision,
  type SkillPublishConfirmDecision,
  type SkillPublishConfirmEvent,
  type SkillPublishConfirmRequest,
} from '../../shared/skillhubPublishConfirm.js';

const CONFIRM_TIMEOUT_MS = 30 * 60_000;

export class InvalidSkillAudienceHintError extends Error {}

export function matchLegacySkillDepartments(slugs: readonly string[], departments: readonly { id: string }[]) {
  const knownIds = new Set(departments.map(({ id }) => id));
  const targets = [...new Set(slugs)];
  const unresolved = targets.filter((id) => !knownIds.has(id)).map((text) => ({
    kind: 'department' as const, text, reason: 'not_found' as const,
  }));
  return { departmentIds: unresolved.length ? [] : targets, members: [], emails: [], unresolved };
}

const publishTasks = new Set<{ sessionId: string; controller: AbortController }>();

export function beginSkillPublishTask(sessionId: string) {
  const task = { sessionId, controller: new AbortController() };
  publishTasks.add(task);
  return { signal: task.controller.signal, release: () => publishTasks.delete(task) };
}

export function cancelSkillPublishTasks(sessionId: string): void {
  for (const task of publishTasks) {
    if (task.sessionId !== sessionId) continue;
    publishTasks.delete(task);
    task.controller.abort();
  }
}

type Broadcast = (event: SkillPublishConfirmEvent) => boolean;

interface Pending {
  send: Broadcast;
  detach: () => void;
  resolve: (decision: SkillPublishConfirmDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SkillPublishConfirmBridge {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly timeoutMs = CONFIRM_TIMEOUT_MS) {}

  request(
    request: Omit<SkillPublishConfirmRequest, 'requestId'>,
    send: Broadcast,
    signal?: AbortSignal,
  ): Promise<SkillPublishConfirmDecision> {
    if (signal?.aborted) return Promise.resolve({ confirmed: false });
    const initialAudience = parseSkillAudience(request.initialAudience);
    if (!initialAudience) return Promise.reject(new InvalidSkillAudienceHintError('Invalid Skill audience hint'));
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, { confirmed: false }), this.timeoutMs);
      timer.unref?.();
      const cancel = () => this.settle(requestId, { confirmed: false });
      const detach = () => signal?.removeEventListener('abort', cancel);
      this.pending.set(requestId, { resolve, timer, send, detach });
      signal?.addEventListener('abort', cancel, { once: true });
      let delivered = false;
      try {
        delivered = send({ ...request, initialAudience, requestId });
      } finally {
        if (!delivered) this.settle(requestId, { confirmed: false });
      }
    });
  }

  resolve(requestId: string, raw: { confirmed: unknown; audience?: unknown }): boolean {
    if (!this.pending.has(requestId)) return false;
    this.settle(requestId, acceptedSkillPublishDecision(raw));
    return true;
  }

  cancelAll(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, { confirmed: false });
  }

  private settle(requestId: string, decision: SkillPublishConfirmDecision): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    pending.detach();
    clearTimeout(pending.timer);
    pending.resolve(decision);
    pending.send({ kind: 'settled', requestId });
  }
}
