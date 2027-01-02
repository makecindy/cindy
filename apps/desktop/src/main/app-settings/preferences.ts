import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { z } from 'zod';
import { APP_PREFERENCE_REQUEST, APP_PREFERENCE_REPLY, appPreferenceSchema,
  type AppPreferenceRequest } from '../../shared/appPreferenceControl.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import { guardTrustedAppRendererIpcOnEvent } from '../security/trustedAppRenderer.js';

const replySchema = z.strictObject({ requestId: z.string().uuid(), ok: z.boolean(), code: z.literal('CONFLICT').optional(),
  state: appPreferenceSchema.required().optional(), themeFamilies: z.array(z.string().max(256)).max(256).optional(),
  modelVisibility: z.strictObject({ visible: z.boolean(), customized: z.boolean() }).optional(),
  modelEngines: z.record(z.string().max(4096), z.enum(['cc', 'codex', 'pi'])).optional(),
  userPrompt: z.string().max(8000).optional(),
  modelEfforts: z.record(z.string().max(4096), z.record(z.string().max(4096), z.string().max(64))).optional(),
  appAction: z.union([z.strictObject({ ok: z.literal(true), result: z.unknown().optional() }),
    z.strictObject({ ok: z.literal(false), code: z.string().max(128), message: z.string().max(1000).optional() })]).optional() });
const pending = new Map<string, { senderId: number; settle: (value: unknown) => void }>();
export function registerPreferenceControlIpc(): void {
  ipcMain.on(APP_PREFERENCE_REPLY, (event, raw: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, APP_PREFERENCE_REPLY)) return;
    const parsed = replySchema.safeParse(raw);
    if (!parsed.success) return;
    const request = pending.get(parsed.data.requestId);
    if (request?.senderId === event.sender.id) request.settle(parsed.data);
  });
}

async function requestWindow(request: Omit<AppPreferenceRequest, 'requestId' | 'ownerStamp' | 'expiresAt'>, timeoutMs: number, signal?: AbortSignal): Promise<z.infer<typeof replySchema>> {
  const window = getDeepLinkMainWindow();
  if (!window || window.isDestroyed()) throw new Error('PREFERENCE_WINDOW_NOT_READY');
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey()) throw new Error('OWNER_SCOPE_CHANGED');
  };
  assertOwner();
  signal?.throwIfAborted();
  const requestId = randomUUID();
  const reply = await new Promise<z.infer<typeof replySchema>>((resolve, reject) => {
    const notifyCancelled = () => {
      if (!window.isDestroyed())
        window.webContents.send(APP_PREFERENCE_REQUEST, { requestId: randomUUID(), ownerStamp: getActiveDataOwnerPushStamp(),
          expiresAt: Date.now() + 5000, operation: 'cancel', cancelRequestId: requestId } satisfies AppPreferenceRequest);
    };
    const stop = () => {
      pending.delete(requestId); clearTimeout(timer);
      reject(new Error('PREFERENCE_REQUEST_ABORTED'));
      void Promise.resolve().then(notifyCancelled).catch(() => undefined);
    };
    const timer = setTimeout(() => { pending.delete(requestId); signal?.removeEventListener('abort', stop); reject(new Error('PREFERENCE_CONFIRMATION_TIMEOUT')); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    pending.set(requestId, { senderId: window.webContents.id, settle: value => {
      pending.delete(requestId); clearTimeout(timer); signal?.removeEventListener('abort', stop); resolve(replySchema.parse(value));
    } });
    try {
      window.webContents.send(APP_PREFERENCE_REQUEST, { requestId, ownerStamp: getActiveDataOwnerPushStamp(),
        expiresAt: Date.now() + timeoutMs, ...request } satisfies AppPreferenceRequest);
    } catch (error) { pending.delete(requestId); clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(error); }
  });
  assertOwner();
  return reply;
}

export async function performAppAction(id: string, args: unknown, timeoutMs: number, signal?: AbortSignal): Promise<NonNullable<z.infer<typeof replySchema>['appAction']>> {
  try {
    const reply = await requestWindow({ operation: 'app-action', appAction: { id, args } }, timeoutMs, signal);
    return reply.appAction ?? { ok: false, code: 'OUTCOME_UNKNOWN' };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'PREFERENCE_WINDOW_NOT_READY') return { ok: false, code: 'WINDOW_NOT_READY', message: '请先打开 Cindy 主窗口，再重试。' };
    if (code === 'PREFERENCE_CONFIRMATION_TIMEOUT' || code === 'PREFERENCE_REQUEST_ABORTED') return { ok: false, code: 'OUTCOME_UNKNOWN' };
    throw error;
  }
}

export async function previewAppAction(id: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await requestWindow({ operation: 'app-action', appAction: { id, args, preview: true } }, 5000).catch(() => undefined);
  const named = reply?.appAction?.ok ? reply.appAction.result : undefined;
  return named && typeof named === 'object' ? { ...args, ...named } : args;
}

export type AppPreferenceExtras = Pick<AppPreferenceRequest, 'modelEngine' | 'userPrompt' | 'expectedUserPrompt' | 'modelEffort'>;
export async function manageAppPreferences(operation: AppPreferenceRequest['operation'], patch?: Record<string, unknown>, modelVisibility?: AppPreferenceRequest['modelVisibility'], extras: AppPreferenceExtras & { expected?: Readonly<Record<string, unknown>> } = {}) {
  if (extras.userPrompt !== undefined && extras.userPrompt.length > 8000) throw new Error('USER_PROMPT_TOO_LONG');
  const parsedPatch = patch === undefined ? undefined : appPreferenceSchema.parse(patch);
  const { expected, ...requestExtras } = extras;
  const parsedExpected = expected === undefined ? undefined : appPreferenceSchema.parse(expected);
  const result = await requestWindow({ operation, ...(modelVisibility ? { modelVisibility } : {}),
    ...Object.fromEntries(Object.entries(requestExtras).filter(([, value]) => value !== undefined)),
    ...(parsedPatch ? { patch: parsedPatch } : {}), ...(parsedExpected ? { expected: parsedExpected } : {}) }, 5000);
  if (!result.ok || !result.state) throw new Error(result.code === 'CONFLICT' ? '[CONFLICT] Preferences changed since they were read' : 'PREFERENCE_NOT_SAVED');
  const reply = result;
  if (parsedPatch && Object.entries(parsedPatch).some(([key, value]) => reply.state?.[key as keyof typeof parsedPatch] !== value))
    throw new Error('PREFERENCE_READBACK_MISMATCH');
  return { value: reply.state, themeFamilies: reply.themeFamilies, ...(reply.modelVisibility ? { modelVisibility: reply.modelVisibility } : {}),
    ...(reply.modelEngines ? { modelEngines: reply.modelEngines } : {}), ...(reply.userPrompt !== undefined ? { userPrompt: reply.userPrompt } : {}),
    ...(reply.modelEfforts ? { modelEfforts: reply.modelEfforts } : {}) };
}
