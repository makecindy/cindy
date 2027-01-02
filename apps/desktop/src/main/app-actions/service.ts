import { z } from 'zod';
import { appActionConfirmKey, appActionRisk, type AppActionDefinition } from '../../shared/appActions/define.js';

export type AppActionOutcome =
  | { ok: true; result?: unknown }
  | { ok: false; code: string; message?: string };

export interface AppActionRequest {
  operation: 'list' | 'run';
  query?: string;
  action?: string;
  args?: Record<string, unknown>;
}

export interface AppActionCaller {
  signal?: AbortSignal;
  assertCurrent(): Promise<void>;
  confirm?(labelKey: string, args: Record<string, unknown>): Promise<boolean>;
}

const DETAIL_LIMIT = 6;
const DEFAULT_TIMEOUT_MS = 30_000;

const stillCurrent = async ({ signal, assertCurrent }: AppActionCaller): Promise<void> => {
  signal?.throwIfAborted();
  await assertCurrent();
  signal?.throwIfAborted();
};

export function createAppActionsService(
  actions: Readonly<Record<string, AppActionDefinition>>,
  perform: (id: string, args: unknown, options: { timeoutMs: number; confirmed: boolean; signal?: AbortSignal }) => Promise<AppActionOutcome>,
  preview: (id: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const entries = Object.entries(actions);
  const describe = ([id, definition]: [string, AppActionDefinition], detailed: boolean) => ({
    action: id,
    title: definition.title,
    confirmation: typeof definition.risk === 'function' ? 'depends-on-args' : definition.risk === 'confirm' ? 'always' : 'none',
    ...(detailed ? { schema: z.toJSONSchema(definition.input) } : {}),
  });
  const find = (id: string) => (Object.hasOwn(actions, id) ? actions[id] : undefined);

  return async (request: AppActionRequest, caller: AppActionCaller): Promise<Record<string, unknown>> => {
    await stillCurrent(caller);
    if (request.operation === 'list') {
      const terms = request.query?.trim().toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
      const exact = request.query && find(request.query.trim());
      const matches = exact
        ? entries.filter(([id]) => id === request.query!.trim())
        : entries.filter(([id, { title }]) => terms.every(term => `${id} ${title}`.toLowerCase().includes(term)));
      const detailed = matches.length <= DETAIL_LIMIT;
      return { scope: 'local', actions: matches.map(entry => describe(entry, detailed)),
        ...(detailed ? {} : { note: `用操作名或更具体的关键词再查一次，匹配不超过 ${DETAIL_LIMIT} 个时返回参数格式。` }) };
    }
    const id = request.action ?? '';
    const definition = find(id);
    if (!definition) return { ok: false, errorCode: 'UNKNOWN_APP_ACTION', message: '没有这个操作；请先用 list_app_actions 查询。' };
    const parsed = definition.input.safeParse(request.args ?? {});
    if (!parsed.success) return { ok: false, errorCode: 'INVALID_ARGS', message: '参数不符合要求，未执行。',
      schema: z.toJSONSchema(definition.input) };
    const confirmed = appActionRisk(definition, parsed.data) === 'confirm';
    if (confirmed) {
      if (!caller.confirm) return { ok: false, errorCode: 'CONFIRMATION_UNAVAILABLE',
        message: '这个操作需要用户当场确认，当前调用方无法显示确认卡，未执行。' };
      const args = parsed.data as Record<string, unknown>;
      if (!await caller.confirm(appActionConfirmKey(id, definition, args), await preview(id, args)))
        return { ok: false, errorCode: 'USER_CANCELLED', message: '用户没有确认，未执行。不要重复请求，除非用户再次要求。' };
    }
    await stillCurrent(caller);
    const outcome = await perform(id, parsed.data, { timeoutMs: definition.timeoutMs ?? DEFAULT_TIMEOUT_MS, confirmed,
      ...(caller.signal ? { signal: caller.signal } : {}) });
    await caller.assertCurrent();
    if (!outcome.ok) return { ok: false, action: id, errorCode: outcome.code,
      message: outcome.message ?? (outcome.code === 'OUTCOME_UNKNOWN'
        ? '没有等到执行结果，可能已经生效；请先读取当前状态，不要直接重试。' : '操作没有完成。') };
    return { scope: 'local', action: id, ...(outcome.result === undefined ? {} : { result: outcome.result }) };
  };
}
