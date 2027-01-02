import { DeviceLinkError } from '@cindy/device-link';

export interface BackgroundCommand {
  taskId: string;
  title?: string;
  toolUseId?: string;
  service: boolean;
}

export type BackgroundCommandOutputResult =
  | { ok: true; text: string; size: number; ageMs: number; truncated: boolean }
  | { ok: false; reason: 'forbidden' | 'not_found' | 'read_failed' | 'unavailable' };

export type BackgroundCommandsFailure = 'unsupported' | 'revoked' | 'unreachable';

export const BACKGROUND_COMMAND_OUTPUT_LINES = 14;

export function pickBackgroundCommands(result: unknown): BackgroundCommand[] {
  const tasks = (result as { tasks?: unknown } | null | undefined)?.tasks;
  if (!Array.isArray(tasks)) return [];
  const picked = new Map<string, BackgroundCommand>();
  for (const raw of tasks) {
    const task = raw as Record<string, unknown> | null;
    if (!task || typeof task.taskId !== 'string' || !task.taskId) continue;
    if (task.taskType !== 'local_bash' || task.provider === 'pi') continue;
    if (picked.has(task.taskId)) continue;
    picked.set(task.taskId, {
      taskId: task.taskId,
      ...(typeof task.title === 'string' && task.title.trim() ? { title: task.title.trim() } : {}),
      ...(typeof task.toolUseId === 'string' && task.toolUseId ? { toolUseId: task.toolUseId } : {}),
      service: task.backgroundCommandKind === 'service',
    });
  }
  return [...picked.values()];
}

export function sameBackgroundCommand(a: BackgroundCommand, b: BackgroundCommand): boolean {
  return a.taskId === b.taskId && a.title === b.title && a.service === b.service && a.toolUseId === b.toolUseId;
}

export function sameBackgroundCommands(a: readonly BackgroundCommand[], b: readonly BackgroundCommand[]): boolean {
  return a.length === b.length && a.every((task, index) => sameBackgroundCommand(task, b[index]));
}

const SERIALIZED_IPC_ERROR_PREFIX_RE =
  /^(?:Error invoking remote method '[^']+':\s*)?(?:Error:\s*)?(?:\[IPC_ERROR\]\s*)?\[([A-Z0-9_]+)\](?:\s|$)/;

function extractBackgroundCommandErrorCode(error: unknown): string | null {
  const structuredCode = error instanceof DeviceLinkError
    ? error.code
    : typeof (error as { code?: unknown } | null)?.code === 'string'
      ? (error as { code: string }).code
      : '';
  if (structuredCode && structuredCode !== 'IPC_ERROR') {
    return structuredCode;
  }
  const message = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === 'string'
      ? (error as { message: string }).message
      : typeof error === 'string' ? error : '';
  return SERIALIZED_IPC_ERROR_PREFIX_RE.exec(message.trimStart())?.[1] ?? null;
}

export function classifyBackgroundCommandsFailure(error: unknown): BackgroundCommandsFailure {
  const code = extractBackgroundCommandErrorCode(error);
  if (
    code === 'CHANNEL_NOT_ALLOWED'
    || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || code === 'UNSUPPORTED_CAPABILITY'
  ) {
    return 'unsupported';
  }
  if (code === 'ACCESS_REVOKED') return 'revoked';
  return 'unreachable';
}

export function tailOutputLines(text: string, maxLines = BACKGROUND_COMMAND_OUTPUT_LINES): string[] {
  // eslint-disable-next-line no-control-regex
  const withoutAnsi = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
  const lines = withoutAnsi.split('\n').map(line => {
    const segments = line.split('\r').filter(segment => segment.length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : '';
  });
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.slice(-maxLines);
}

export function outputUnavailableMessageKey(
  result: Extract<BackgroundCommandOutputResult, { ok: false }>,
  ended: boolean,
): string {
  if (result.reason === 'not_found') return 'session.backgroundCommands.outputCleaned';
  if (ended) return 'session.backgroundCommands.outputEnded';
  return 'session.backgroundCommands.outputUnavailable';
}
