export const DEFINITIVE_REFRESH_FAILURE_CODES: ReadonlySet<string> = new Set([
  'REFRESH_TOKEN_EXPIRED',
  'INVALID_REFRESH_TOKEN',
  'MEMBERSHIP_DISABLED',
  'ACCOUNT_UNAVAILABLE',
]);

export const FOREIGN_DEVICE_REFRESH_FAILURE_CODE = 'DEVICE_MISMATCH';

const REPLACEMENT_RETRY_ELIGIBLE_CODES: ReadonlySet<string> = new Set(['INVALID_REFRESH_TOKEN']);

export interface RefreshErrorBody {
  error?: { code?: string; message?: string };
}

export function isDefinitiveRefreshFailure(result: { ok: boolean; status?: number; data: unknown }): boolean {
  if (result.ok) return false;
  const code = (result.data as RefreshErrorBody | null)?.error?.code;
  if (code === 'ACCOUNT_UNAVAILABLE' && result.status !== 401 && result.status !== 403) return false;
  return typeof code === 'string' && DEFINITIVE_REFRESH_FAILURE_CODES.has(code);
}

export function isForeignDeviceRefreshFailure(result: { ok: boolean; data: unknown }): boolean {
  if (result.ok) return false;
  return getRefreshErrorCode(result) === FOREIGN_DEVICE_REFRESH_FAILURE_CODE;
}

function getRefreshErrorCode(result: { data: unknown }): string | undefined {
  return (result.data as RefreshErrorBody | null)?.error?.code;
}

function isReplacementRetryEligibleFailure(result: { ok: boolean; data: unknown }): boolean {
  if (result.ok) return false;
  const code = getRefreshErrorCode(result);
  return typeof code === 'string' && REPLACEMENT_RETRY_ELIGIBLE_CODES.has(code);
}

export function getRefreshTokenReplacementCandidate(
  requestedToken: string,
  latestStoredToken: string | null,
): string | null {
  return pickRefreshTokenReplacementCandidate(requestedToken, [latestStoredToken]);
}

export function pickRefreshTokenReplacementCandidate(
  requestedToken: string,
  candidates: readonly (string | null | undefined)[],
): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate === requestedToken) continue;
    return candidate;
  }
  return null;
}

export type SessionExpiredReason =
  | 'replaced-elsewhere'
  | 'expired'
  | 'device-mismatch'
  | 'account-unavailable'
  | 'credential-lost'
  | 'unknown';

export function resolveSessionExpiredReason(code: string | undefined): SessionExpiredReason {
  switch (code) {
    case 'INVALID_REFRESH_TOKEN':
      return 'replaced-elsewhere';
    case 'REFRESH_TOKEN_EXPIRED':
      return 'expired';
    case 'DEVICE_MISMATCH':
      return 'device-mismatch';
    case 'ACCOUNT_UNAVAILABLE':
    case 'MEMBERSHIP_DISABLED':
      return 'account-unavailable';
    default:
      return 'unknown';
  }
}

export type RefreshFailureAction =
  | { kind: 'transient-failure' }
  | { kind: 'definitive-failure' }
  | { kind: 'foreign-device' }
  | { kind: 'replacement-retry'; refreshToken: string };

export function resolveRefreshFailureAction(
  result: {
    ok: boolean;
    status?: number;
    data: unknown;
  },
  requestedToken: string,
  latestStoredToken: string | null,
): RefreshFailureAction {
  if (isForeignDeviceRefreshFailure(result)) return { kind: 'foreign-device' };
  if (!isDefinitiveRefreshFailure(result)) return { kind: 'transient-failure' };
  if (!isReplacementRetryEligibleFailure(result)) return { kind: 'definitive-failure' };
  const replacement = getRefreshTokenReplacementCandidate(requestedToken, latestStoredToken);
  if (replacement) return { kind: 'replacement-retry', refreshToken: replacement };
  return { kind: 'definitive-failure' };
}

export interface RefreshFetchResult<T> {
  ok: boolean;
  status: number;
  data: T;
  retryAt?: number;
}

export interface RefreshFailureInfo {
  attempt: number;
  status: number;
  code?: string;
  definitive: boolean;
  willRetry: boolean;
}

export interface RefreshReplacementRetryInfo {
  replacementRetry: number;
  attempts: number;
  status: number;
  code?: string;
}

export interface RefreshReplacementRecheckInfo {
  attempts: number;
  status: number;
  code?: string;
  delayMs: number;
}

const RATE_LIMIT_WINDOW_MS = 60_000;

export async function runRefreshWithTransientRetry<T>(
  doRefresh: () => Promise<RefreshFetchResult<T>>,
  opts?: {
    retryDelaysMs?: readonly number[];
    rateLimitDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    onFailure?: (info: RefreshFailureInfo) => void;
  },
): Promise<{ result: RefreshFetchResult<T>; attempts: number }> {
  const retryDelaysMs = opts?.retryDelaysMs ?? [1000, 2000];
  const rateLimitDelayMs = opts?.rateLimitDelayMs ?? RATE_LIMIT_WINDOW_MS;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let result = await doRefresh();
  let attempts = 1;
  for (const delayMs of retryDelaysMs) {
    if (result.ok) break;
    const definitive = isDefinitiveRefreshFailure(result);
    const foreignDevice = isForeignDeviceRefreshFailure(result);
    const skipRateLimited = result.status === 429 && rateLimitDelayMs <= 0;
    opts?.onFailure?.({
      attempt: attempts,
      status: result.status,
      code: (result.data as RefreshErrorBody | null)?.error?.code,
      definitive,
      willRetry: !definitive && !foreignDevice && !skipRateLimited,
    });
    if (definitive || foreignDevice) return { result, attempts };
    if (skipRateLimited) return { result, attempts };
    const effectiveDelay = result.status === 429 ? rateLimitDelayMs : delayMs;
    await sleep(effectiveDelay);
    result = await doRefresh();
    attempts += 1;
  }
  if (!result.ok) {
    opts?.onFailure?.({
      attempt: attempts,
      status: result.status,
      code: (result.data as RefreshErrorBody | null)?.error?.code,
      definitive: isDefinitiveRefreshFailure(result),
      willRetry: false,
    });
  }
  return { result, attempts };
}

export async function runRefreshWithReplacementRetry<T>(
  initialRefreshToken: string,
  opts: {
    doRefresh: (refreshToken: string) => Promise<RefreshFetchResult<T>>;
    readLatestStoredTokens: () => readonly (string | null | undefined)[];
    transientRetry?: {
      retryDelaysMs?: readonly number[];
      rateLimitDelayMs?: number;
      sleep?: (ms: number) => Promise<void>;
      onFailure?: (info: RefreshFailureInfo) => void;
    };
    maxReplacementRetries?: number;
    replacementRecheck?: {
      delaysMs?: readonly number[];
      sleep?: (ms: number) => Promise<void>;
      onBeforeRecheck?: (info: RefreshReplacementRecheckInfo) => void;
    };
    onReplacementRetry?: (info: RefreshReplacementRetryInfo) => void;
  },
): Promise<{
  result: RefreshFetchResult<T>;
  attempts: number;
  requestedToken: string;
  replacementRetries: number;
  replacementRetryExhausted: boolean;
  failureAction?: RefreshFailureAction;
  rejectedTokens: readonly string[];
}> {
  let requestedToken = initialRefreshToken;
  let attempts = 0;
  let replacementRetries = 0;
  const maxReplacementRetries = Math.max(0, opts.maxReplacementRetries ?? 2);
  const replacementRecheckDelaysMs = opts.replacementRecheck?.delaysMs ?? [];
  const replacementRecheckSleep =
    opts.replacementRecheck?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rejectedTokens = new Set<string>();

  const nextReplacementCandidate = (requestedToken: string): string | null =>
    pickRefreshTokenReplacementCandidate(
      requestedToken,
      opts.readLatestStoredTokens().filter((token) => !token || !rejectedTokens.has(token)),
    );

  while (true) {
    const run = opts.transientRetry
      ? await runRefreshWithTransientRetry(
          () => opts.doRefresh(requestedToken),
          opts.transientRetry,
        )
      : { result: await opts.doRefresh(requestedToken), attempts: 1 };
    attempts += run.attempts;

    if (run.result.ok) {
      return {
        result: run.result,
        attempts,
        requestedToken,
        replacementRetries,
        replacementRetryExhausted: false,
        rejectedTokens: [...rejectedTokens],
      };
    }

    rejectedTokens.add(requestedToken);

    let action = resolveRefreshFailureAction(
      run.result,
      requestedToken,
      nextReplacementCandidate(requestedToken),
    );

    if (action.kind === 'definitive-failure' && isReplacementRetryEligibleFailure(run.result)) {
      for (const delayMs of replacementRecheckDelaysMs) {
        opts.replacementRecheck?.onBeforeRecheck?.({
          attempts,
          status: run.result.status,
          code: getRefreshErrorCode(run.result),
          delayMs,
        });
        if (delayMs > 0) await replacementRecheckSleep(delayMs);
        action = resolveRefreshFailureAction(
          run.result,
          requestedToken,
          nextReplacementCandidate(requestedToken),
        );
        if (action.kind !== 'definitive-failure') break;
      }
    }

    if (action.kind !== 'replacement-retry') {
      return {
        result: run.result,
        attempts,
        requestedToken,
        replacementRetries,
        replacementRetryExhausted: false,
        failureAction: action,
        rejectedTokens: [...rejectedTokens],
      };
    }

    if (replacementRetries >= maxReplacementRetries) {
      return {
        result: run.result,
        attempts,
        requestedToken,
        replacementRetries,
        replacementRetryExhausted: true,
        failureAction: action,
        rejectedTokens: [...rejectedTokens],
      };
    }

    replacementRetries += 1;
    opts.onReplacementRetry?.({
      replacementRetry: replacementRetries,
      attempts,
      status: run.result.status,
      code: (run.result.data as RefreshErrorBody | null)?.error?.code,
    });
    requestedToken = action.refreshToken;
  }
}
