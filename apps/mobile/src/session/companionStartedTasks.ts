import { parseSessionDeepLinkUrl } from './sessionLinks';

export interface MobileBotStartedTask {
  sessionId: string;
  title: string | null;
  created: boolean;
  orcaDispatch?: true;
  orcaWorkerRef?: true;
  orcaWorkerId?: string;
}

export function orcaDispatchBlockId(accountGeneration: number, hostDeviceId: string | undefined, messageKey: string): string {
  return `orca-dispatch:${JSON.stringify([accountGeneration, hostDeviceId, messageKey])}`;
}

export type MobileLinkedTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

function isSendToSessionTool(toolName: string, input: unknown): boolean {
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

export function startedTaskFromTool(toolName: string, input: unknown, content: string): MobileBotStartedTask | null {
  const projected = toolName.endsWith('call_tool') && input == null;
  if (!projected && !isSendToSessionTool(toolName, input)) return null;
  const receipt = readReceiptObject(content);
  if (!receipt || (projected && typeof receipt.wake_kind !== 'string')) return null;
  const taskLink = typeof receipt.task_link === 'string' && parseSessionDeepLinkUrl(receipt.task_link.trim())
    ? receipt.task_link.trim()
    : null;
  const sessionId = taskLink ?? (receipt.target_session_id as string).trim();
  const title = typeof receipt.target_title === 'string' && receipt.target_title.trim()
    ? receipt.target_title.trim()
    : null;
  return {
    sessionId,
    title,
    created: receipt.wake_kind === 'created' || receipt.wake_kind === 'provisioning',
  };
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
    if (left.sessionId !== right.sessionId || left.title !== right.title || left.created !== right.created || left.orcaDispatch !== right.orcaDispatch || left.orcaWorkerRef !== right.orcaWorkerRef || left.orcaWorkerId !== right.orcaWorkerId) {
      return false;
    }
  }
  return true;
}
