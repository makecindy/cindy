/**
 * Teammate chat started-task receipts and task-letter helpers (mirrors Desktop BotStartedTasks).
 *
 * Pure module (no React Native import) so normalization, timeline presentation, store status
 * resolution, and Node unit tests share one authoritative implementation.
 */

export interface MobileBotStartedTask {
  sessionId: string;
  /** Title from the receipt; the live title wins when known. */
  title: string | null;
  created: boolean;
}

export type MobileLinkedTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

export function isSendToSessionTool(toolName: string, input: unknown): boolean {
  if (/send_to_session$/.test(toolName)) return true;
  if (!/call_tool$/.test(toolName)) return false;
  let parsed = input as { name?: unknown } | string | null | undefined;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as { name?: unknown };
    } catch {
      return false;
    }
  }
  return Boolean(parsed && typeof parsed === 'object' && parsed.name === 'send_to_session');
}

export function isProjectedCallTool(toolName: string, input: unknown): boolean {
  return /call_tool$/.test(toolName) && (input === null || input === undefined);
}

function readReceiptObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return readReceiptObject(JSON.parse(trimmed));
    } catch {
      if (!trimmed.includes('\n')) return null;
      for (const line of trimmed.split('\n')) {
        const candidate = line.trim();
        if (!candidate.startsWith('{')) continue;
        try {
          const found = readReceiptObject(JSON.parse(candidate));
          if (found) return found;
        } catch {
          // ignore non-JSON lines
        }
      }
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const found = readReceiptObject((part as { text?: unknown } | null)?.text ?? part);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.ok === true && typeof record.target_session_id === 'string' && record.target_session_id.trim()) {
      return record;
    }
  }
  return null;
}

export function parseSendToSessionReceipt(
  content: unknown,
  options?: { requireWakeKind?: boolean },
): MobileBotStartedTask | null {
  const receipt = readReceiptObject(content);
  if (!receipt) return null;
  if (options?.requireWakeKind && typeof receipt.wake_kind !== 'string') return null;
  const sessionId = (receipt.target_session_id as string).trim();
  const title = typeof receipt.target_title === 'string' && receipt.target_title.trim()
    ? receipt.target_title.trim()
    : null;
  return {
    sessionId,
    title,
    created: receipt.wake_kind === 'created',
  };
}

/** Deduplicate tasks within one turn in call order, keeping latest title and OR-ing created. */
export function mergeBotStartedTasks(tasks: readonly MobileBotStartedTask[]): MobileBotStartedTask[] {
  if (tasks.length === 0) return [];
  const byId = new Map<string, MobileBotStartedTask>();
  for (const task of tasks) {
    const previous = byId.get(task.sessionId);
    byId.set(task.sessionId, {
      sessionId: task.sessionId,
      title: task.title ?? previous?.title ?? null,
      created: previous?.created === true || task.created,
    });
  }
  return [...byId.values()];
}

export function botStartedTasksEqual(
  a: readonly MobileBotStartedTask[] | undefined,
  b: readonly MobileBotStartedTask[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.sessionId !== right.sessionId || left.title !== right.title || left.created !== right.created) {
      return false;
    }
  }
  return true;
}

/**
 * Current state of a linked task, matching Desktop `resolveLinkedTaskStatus`:
 * archived/deleted tasks keep only the link; unknown remote tasks show nothing when silent.
 */
export function resolveMobileLinkedTaskStatus({
  running,
  livePhase,
  hasPending,
  known,
  archivedOrDeleted = false,
}: {
  running: boolean;
  livePhase: 'running' | 'needs-interaction' | 'completed' | 'error' | undefined;
  hasPending: boolean;
  known: boolean;
  archivedOrDeleted?: boolean;
}): MobileLinkedTaskStatus | null {
  if (archivedOrDeleted) return null;
  if (hasPending || livePhase === 'needs-interaction') return 'needs-action';
  if (running || livePhase === 'running') return 'running';
  if (livePhase === 'error') return 'error';
  return known || livePhase === 'completed' ? 'idle' : null;
}

/** First non-empty line of a task letter for the collapsed single-line pill. */
export function extractBotTaskLetterPreview(body: string): string {
  return (body.split('\n').find((line) => line.trim()) ?? '').trim();
}
