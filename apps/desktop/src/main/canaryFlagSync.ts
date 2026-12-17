export interface FeatureFlagsFetchResult {
  ok: boolean;
  status: number;
  data: unknown;
}

export interface CanaryFlagSyncRequest {
  token: string;
  expectedAuthEpoch: number;
  expectedUserId: string;
}

export interface CanaryFlagSyncDeps {
  fetchFeatureFlags(token: string): Promise<FeatureFlagsFetchResult>;
  readCurrentAuthIdentity(): { authEpoch: number; userId: string | null };
  persistFlag(isCanary: boolean): void;
}

export type CanaryFlagSyncOutcome =
  | { kind: 'synced'; isCanary: boolean; defaultEnableBeta?: boolean }
  | {
      kind: 'preserved';
      reason: 'request-failed' | 'invalid-response' | 'stale-auth';
      status?: number;
      defaultEnableBeta?: boolean;
    };

export async function syncCanaryFlagAfterAuth(
  request: CanaryFlagSyncRequest,
  deps: CanaryFlagSyncDeps,
): Promise<CanaryFlagSyncOutcome> {
  let result: FeatureFlagsFetchResult;
  try {
    result = await deps.fetchFeatureFlags(request.token);
  } catch {
    return { kind: 'preserved', reason: 'request-failed', status: 0 };
  }

  if (!result.ok) {
    return { kind: 'preserved', reason: 'request-failed', status: result.status };
  }

  const flags =
    result.data && typeof result.data === 'object'
      ? (result.data as { isCanary?: unknown; defaultEnableBeta?: unknown })
      : undefined;
  const isCanary = flags?.isCanary;
  const defaultEnableBeta = readOptionalDefaultEnableBeta(flags?.defaultEnableBeta);
  if (typeof isCanary !== 'boolean') {
    return {
      kind: 'preserved',
      reason: 'invalid-response',
      status: result.status,
      ...defaultEnableBeta,
    };
  }

  const current = deps.readCurrentAuthIdentity();
  if (
    current.authEpoch !== request.expectedAuthEpoch ||
    current.userId !== request.expectedUserId
  ) {
    return { kind: 'preserved', reason: 'stale-auth', ...defaultEnableBeta };
  }

  deps.persistFlag(isCanary);
  return { kind: 'synced', isCanary, ...defaultEnableBeta };
}

function readOptionalDefaultEnableBeta(
  value: unknown,
): { defaultEnableBeta: true } | Record<string, never> {
  return value === true ? { defaultEnableBeta: true } : {};
}
