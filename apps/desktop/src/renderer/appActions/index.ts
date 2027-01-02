import { APP_ACTIONS } from '../../shared/appActions';
import { i18n } from '@/i18n';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { AppActionError, isSignedIn, trackRun } from './error';
import { desktopHandlers } from './desktop';
import { mediaHandlers } from './media';
import { storageHandlers } from './storage';
import { modelsHandlers } from './models';
import { devicesHandlers } from './devices';
import { accountHandlers } from './account';
import { groupsHandlers } from './groups';
import { extensionsHandlers } from './extensions';
import { tasksHandlers } from './tasks';
import { setupHandlers } from './setup';
import { nameActionTargets } from './targets';

type Handler = (args: unknown) => Promise<unknown>;
export const appActionHandlers = {
  ...desktopHandlers,
  ...mediaHandlers,
  ...storageHandlers,
  ...modelsHandlers,
  ...devicesHandlers,
  ...accountHandlers,
  ...groupsHandlers,
  ...extensionsHandlers,
  ...tasksHandlers,
  ...setupHandlers,
} as unknown as Readonly<Record<string, Handler>>;

const RESULT_LIMIT = 120_000;

function plain(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  if (text.length > RESULT_LIMIT) return { truncated: true, preview: text.slice(0, RESULT_LIMIT) };
  return JSON.parse(text) as unknown;
}

export async function previewAppAction(request: { id: string; args: unknown } | undefined) {
  const definition = request && Object.hasOwn(APP_ACTIONS, request.id) ? APP_ACTIONS[request.id] : undefined;
  const parsed = definition?.input.safeParse(request?.args);
  if (!request || !parsed?.success) return { ok: false as const, code: 'ACTION_UNAVAILABLE' };
  return { ok: true as const, result: await nameActionTargets(request.id, parsed.data as Record<string, unknown>) };
}

export async function runAppAction(request: { id: string; args: unknown } | undefined) {
  const definition = request && Object.hasOwn(APP_ACTIONS, request.id) ? APP_ACTIONS[request.id] : undefined;
  const handler = request && Object.hasOwn(appActionHandlers, request.id) ? appActionHandlers[request.id] : undefined;
  const parsed = definition?.input.safeParse(request?.args);
  if (!definition || !handler || !parsed?.success) return { ok: false as const, code: 'ACTION_UNAVAILABLE' };
  const release = trackRun();
  try {
    const result = plain(await handler(parsed.data));
    return { ok: true as const, ...(result === undefined ? {} : { result }) };
  } catch (error) {
    if (error instanceof AppActionError) return { ok: false as const, code: error.code, message: error.message.slice(0, 1000) };
    const ipc = extractIpcError(error);
    if (!ipc) return { ok: false as const, code: 'ACTION_FAILED' };
    if (ipc.code === 'PERMISSION_DENIED' && !isSignedIn()) return { ok: false as const, code: 'AUTH_REQUIRED', message: '请先登录 Cindy。' };
    const key = mapIpcErrorToI18nKey(error);
    return { ok: false as const, code: ipc.code, ...(i18n.exists(key) ? { message: i18n.t(key).slice(0, 1000) } : {}) };
  } finally {
    release();
  }
}
