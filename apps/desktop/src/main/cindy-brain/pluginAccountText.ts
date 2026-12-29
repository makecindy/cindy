import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { AccountTextReceipt } from '../../shared/ghost.js';
import type { AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
import type {
  EvaluationFailureCode,
  UtilityTextRequestOptions,
} from '../utility-model/oneShotCandidatesCore.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import {
  GHOST_FORM_DESCRIPTION_MAX_CHARS,
  GHOST_FORM_MAX_OPTIONS,
  GHOST_FORM_OPTION_LABEL_MAX_CHARS,
  GHOST_FORM_TITLE_MAX_CHARS,
  type GhostFormAnswer,
  type GhostFormSpec,
} from '../../shared/ghostForm.js';
import { PluginLifecycleInvalidated } from './pluginRetirement.js';

interface AccountChoice {
  accountId: string;
  identity: string;
  label: string;
}

export type AccountTextPickerErrorCode =
  | 'PERMISSION_DENIED'
  | 'UNAVAILABLE'
  | 'BUSY'
  | 'CANCELLED'
  | 'LIFECYCLE_INVALIDATED';

export class AccountTextPickerError extends Error {
  constructor(
    readonly errorCode: AccountTextPickerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AccountTextPickerError';
  }
}

export interface AccountTextPorts {
  scope?: string;
  instanceKey?: string;
  dir?: string;
  scopeEpoch?: string | number;
  providerLabel?(providerId: string): string | undefined;
  list(providerId: string, model: string): Promise<AccountChoice[] | null>;
  choose(spec: GhostFormSpec, signal?: AbortSignal): Promise<GhostFormAnswer>;
  generate(prompt: string, options: UtilityTextRequestOptions & { providerId: string }): Promise<UtilityTextResult>;
  onDispatching?(active: boolean): void;
  current(): boolean;
  chinese: boolean;
  signal?: AbortSignal;
}

const ALLOWED_KEYS = new Set([
  'type',
  'kind',
  'providerId',
  'model',
  'prompt',
  'callId',
  'requestId',
]);
const MAX_CALL_ID_LEN = 128;
const MAX_PROMPT_CHARS = 8192;
const REQUEST_TIMEOUT_MS = 60_000;
const ALIAS_SECRET = randomBytes(32);

const fail = (errorCode: string, message: string) => ({ ok: false as const, errorCode, message });
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:/-]{1,128}$/.test(id);

function isLifecycleInvalidated(error: unknown): boolean {
  return error instanceof PluginLifecycleInvalidated
    || (error instanceof Error && error.name === 'PluginLifecycleInvalidated');
}

function aliasScopeKey(ports: AccountTextPorts): string {
  if (!ports.scope) return randomUUID();
  return JSON.stringify([ports.scope, ports.instanceKey ?? '', ports.dir ?? '', ports.scopeEpoch ?? '']);
}

function opaqueAccountAlias(scopeKey: string, providerId: string, choice: AccountChoice): string {
  const digest = createHmac('sha256', ALIAS_SECRET)
    .update(JSON.stringify([scopeKey, providerId, choice.accountId, choice.identity]))
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `Account ${digest}`;
}

function stripLeadingIndex(label: string): string {
  return label.replace(/^#\d+\s*·\s*/, '');
}

function mergeAuxiliaryTokens(current: AuxiliaryTokens | null, next: AuxiliaryTokens): AuxiliaryTokens {
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const inputTokens = sum(current?.inputTokens, next.inputTokens);
  const outputTokens = sum(current?.outputTokens, next.outputTokens);
  const cacheReadTokens = sum(current?.cacheReadTokens, next.cacheReadTokens);
  const cacheCreateTokens = sum(current?.cacheCreateTokens, next.cacheCreateTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreateTokens !== undefined ? { cacheCreateTokens } : {}),
  };
}

function attributedUsage(
  selectedAccountId: string,
  actualAccountId: string | undefined,
  usage: AuxiliaryTokens | null,
  reportedModel: string | undefined,
): { usage?: AuxiliaryTokens | null; reportedModel?: string } {
  if (actualAccountId !== undefined && actualAccountId !== selectedAccountId) return {};
  return {
    ...(usage !== null ? { usage } : {}),
    ...(reportedModel ? { reportedModel } : {}),
  };
}

function mapEvaluationFailure(
  code: EvaluationFailureCode | undefined,
  reason: string,
): { errorCode: string; message: string } {
  if (code === 'BUSY') {
    return { errorCode: 'BUSY', message: 'The selected account is busy. No account switch.' };
  }
  if (code === 'ACCOUNT_LIMITED') {
    return { errorCode: 'ACCOUNT_LIMITED', message: 'The selected account reached its quota limit. No account switch.' };
  }
  if (code === 'ACCOUNT_CHANGED') {
    return { errorCode: 'SOURCE_MISMATCH', message: 'The selected account changed. Result discarded.' };
  }
  if (code === 'COOLING') {
    return { errorCode: 'ACCOUNT_UNAVAILABLE', message: 'The selected account is cooling down. No account switch.' };
  }
  if (code === 'PAUSED') {
    return { errorCode: 'ACCOUNT_UNAVAILABLE', message: 'The selected account is paused. No account switch.' };
  }
  if (code === 'LOGIN_REQUIRED') {
    return { errorCode: 'ACCOUNT_UNAVAILABLE', message: 'The selected account requires sign-in. No account switch.' };
  }
  if (code === 'ACCOUNT_UNAVAILABLE') {
    return { errorCode: 'ACCOUNT_UNAVAILABLE', message: 'The selected account is unavailable. No account switch.' };
  }
  return {
    errorCode: 'GENERATION_FAILED',
    message: 'Request failed (' + reason + '). No account switch. Check availability and quota.',
  };
}

function sanitizeChoices(rows: readonly AccountChoice[]): AccountChoice[] {
  const byId = new Map<string, AccountChoice | null>();
  for (const row of rows) {
    if (typeof row.accountId !== 'string' || !row.accountId.trim()) continue;
    if (typeof row.identity !== 'string' || !row.identity.trim()) continue;
    if (!byId.has(row.accountId)) {
      byId.set(row.accountId, row);
      continue;
    }
    const existing = byId.get(row.accountId);
    if (existing && existing.identity !== row.identity) byId.set(row.accountId, null);
  }
  return [...byId.values()].filter((row): row is AccountChoice => row !== null);
}

export async function runAccountText(input: Record<string, unknown>, ports: AccountTextPorts): Promise<AccountTextReceipt> {
  const invalid = fail('INVALID_INPUT', 'Provide providerId, model, and a single prompt of up to 8192 characters.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid;
  const { providerId, model, prompt, callId } = input;
  if (!validId(providerId) || !validId(model)
    || typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS
    || (callId !== undefined && (typeof callId !== 'string' || callId.length === 0 || callId.length > MAX_CALL_ID_LEN))
    || Object.keys(input).some(k => !ALLOWED_KEYS.has(k))) return invalid;

  const revoked = fail('PERMISSION_DENIED', 'Account or plugin approval changed. Start a new request.');
  const cancelled = () => fail('CANCELLED', 'No request was sent.');
  if (ports.signal?.aborted) return cancelled();
  if (!ports.current()) return revoked;

  let rawChoices: AccountChoice[] | null;
  try {
    rawChoices = await ports.list(providerId, model);
  } catch {
    if (ports.signal?.aborted) return cancelled();
    if (!ports.current()) return revoked;
    return fail('ACCOUNT_UNAVAILABLE', 'Could not read available accounts. No request was sent.');
  }
  if (ports.signal?.aborted) return cancelled();
  if (!ports.current()) return revoked;
  if (!rawChoices) return fail('UNSUPPORTED_CAPABILITY', 'Only local OpenAI subscription Codex models are supported.');

  const choices = sanitizeChoices(rawChoices);
  if (!choices.length) return fail('ACCOUNT_UNAVAILABLE', 'No verified account is connected to this provider.');
  if (choices.length > GHOST_FORM_MAX_OPTIONS) return fail('TOO_MANY_ACCOUNTS', 'The account picker supports up to 50 accounts.');

  const zh = ports.chinese;
  const providerLabel = ports.providerLabel?.(providerId)?.trim() || providerId;
  const options = choices.map(({ label }, i) => ({
    value: randomUUID(),
    label: (`${i + 1}. ${stripLeadingIndex(label)}`).slice(0, GHOST_FORM_OPTION_LABEL_MAX_CHARS),
  }));
  const description = (zh
    ? `${providerLabel} / ${model} · 1 次请求，将使用所选账号的配额。插件仅收到不透明别名。`
    : `${providerLabel} / ${model} · 1 request using the selected account quota. The plugin receives only an opaque alias.`)
    .slice(0, GHOST_FORM_DESCRIPTION_MAX_CHARS);

  let answer: GhostFormAnswer;
  try {
    answer = await ports.choose({
      title: (zh ? '选择账号' : 'Choose account').slice(0, GHOST_FORM_TITLE_MAX_CHARS),
      description,
      fields: [{ type: 'select', key: 'account', required: true, label: zh ? '账号' : 'Account', options, placeholder: null, hint: null }],
      submitText: zh ? '允许并调用' : 'Run',
      cancelText: null, action: null, values: {},
    }, ports.signal);
  } catch (error) {
    if (isLifecycleInvalidated(error)) return revoked;
    if (error instanceof AccountTextPickerError) {
      if (error.errorCode === 'LIFECYCLE_INVALIDATED' || error.errorCode === 'PERMISSION_DENIED') return revoked;
      if (ports.signal?.aborted) return cancelled();
      if (!ports.current()) return revoked;
      return fail(error.errorCode, error.message);
    }
    if (ports.signal?.aborted) return cancelled();
    if (!ports.current()) return revoked;
    return fail('UNAVAILABLE', 'The account picker window is unavailable. No request was sent.');
  }
  if (ports.signal?.aborted) return cancelled();
  if (!ports.current()) return revoked;
  if (answer.outcome !== 'submit') return cancelled();
  const value = (answer.values as { account?: unknown } | null)?.account;
  const selected = choices[options.findIndex(option => option.value === value)];
  if (!selected) return fail('CANCELLED', 'No account selected.');

  const accountRef = randomUUID();
  const accountLabel = opaqueAccountAlias(aliasScopeKey(ports), providerId, selected);
  let actual: string | undefined;
  let usage: AuxiliaryTokens | null = null;
  let reportedModel: string | undefined;
  let evaluationFailure: EvaluationFailureCode | undefined;

  ports.onDispatching?.(true);
  try {
    let result: UtilityTextResult;
    try {
      result = await ports.generate(prompt, {
        source: 'plugin-account-text',
        signal: ports.signal,
        providerId,
        model,
        agentKind: 'codex',
        timeoutMs: REQUEST_TIMEOUT_MS,
        evaluation: {
          accountId: selected.accountId,
          identity: selected.identity,
          selected: (id: string) => { actual = id; },
        },
        beforeDispatch: async route => !ports.signal?.aborted && ports.current()
          && actual === selected.accountId && route.agentKind === 'codex'
          && route.providerId === providerId && route.model === model,
        onUsage: tokens => {
          usage = mergeAuxiliaryTokens(usage, tokens);
        },
        onReportedModel: name => {
          const trimmed = name.trim();
          if (trimmed) reportedModel = trimmed;
        },
        onEvaluationFailure: code => {
          evaluationFailure = code;
        },
      });
    } catch {
      if (ports.signal?.aborted) {
        return {
          ...fail('CANCELLED', 'Request was cancelled.'),
          ...attributedUsage(selected.accountId, actual, usage, reportedModel),
        };
      }
      if (!ports.current()) return revoked;
      return {
        ...fail('GENERATION_FAILED', 'Request failed unexpectedly. No account switch. Check availability and quota.'),
        ...attributedUsage(selected.accountId, actual, usage, reportedModel),
      };
    }
    if (ports.signal?.aborted) {
      return {
        ...fail('CANCELLED', 'Request was cancelled.'),
        ...attributedUsage(selected.accountId, actual, usage, reportedModel),
      };
    }
    if (!ports.current()) return revoked;
    if (!result.ok) {
      const mapped = mapEvaluationFailure(evaluationFailure, result.reason);
      return {
        ...fail(mapped.errorCode, mapped.message),
        ...(evaluationFailure === 'ACCOUNT_CHANGED' ? {} : attributedUsage(selected.accountId, actual, usage, reportedModel)),
      };
    }
    if (actual !== selected.accountId || result.providerId !== providerId || result.model !== model) {
      return fail('SOURCE_MISMATCH', 'Request could not be attributed to the selected account. Result discarded.');
    }
    return {
      ok: true,
      text: result.text,
      providerId,
      model,
      accountRef,
      accountLabel,
      usage,
      ...(reportedModel ? { reportedModel } : {}),
    };
  } finally {
    ports.onDispatching?.(false);
  }
}
