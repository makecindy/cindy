export type ConnectionTokenKind = 'organization' | 'public' | 'debug';

export interface IssuedConnectionToken {
  token: string;
  expiresIn: number;
  audience: string;
  grantSource?: 'personal' | 'organization' | 'debug';
}

export interface ConnectionTokenContext {
  kind: ConnectionTokenKind;
  hostname?: string;
  releaseId?: string;
}

export interface ConnectionTokenRequest {
  membershipId: string;
  audience: string;
  kind?: ConnectionTokenKind;
  hostname?: string;
  releaseId?: string;
  revision?: string;
}

export interface ConnectionTokenProviderDeps {
  issue(audience: string, context?: ConnectionTokenContext): Promise<IssuedConnectionToken>;
  now?: () => number;
}

export type ConnectionTokenFailureKind = 'denied' | 'unavailable' | 'rate-limited' | 'unauthorized';

export class ConnectionTokenError extends Error {
  constructor(
    public readonly failure: ConnectionTokenFailureKind,
    public readonly code: string,
    public readonly tokenKind: ConnectionTokenKind,
    public readonly cached = false,
  ) {
    super(`Connection token unavailable (${failure}:${code})`);
    this.name = 'ConnectionTokenError';
  }
}

export const PLUGIN_IDENTITY_DENIAL_CODES = Object.freeze([
  'PLUGIN_NOT_LISTED',
  'PLUGIN_IDENTITY_DEFAULT_INSTALL',
  'RELEASE_NOT_APPROVED',
  'AUDIENCE_MISMATCH',
  'HOST_NOT_DECLARED',
  'ORG_NOT_ADOPTED',
  'MEMBER_NOT_IN_AUDIENCE',
  'DEBUG_AUDIENCE_FORBIDDEN',
] as const);

export const PLUGIN_IDENTITY_ERROR_CODES = Object.freeze([
  ...PLUGIN_IDENTITY_DENIAL_CODES,
  'PERMISSION_DENIED',
  'MEMBERSHIP_DISABLED',
  'INVALID_PARAMS',
  'RATE_LIMITED',
  'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE',
  'PLUGIN_IDENTITY_KEY_NOT_READY',
  'PLUGIN_IDENTITY_DISABLED',
] as const);

export const PLUGIN_IDENTITY_REJECTED_BY_PLUGIN = 'REJECTED_BY_PLUGIN';

function isCachedIdentityDenial(code: string | null): code is string {
  return code !== null && (PLUGIN_IDENTITY_DENIAL_CODES as readonly string[]).includes(code);
}

export interface ConnectionTokenHttpRequest {
  path: string;
  body: Record<string, string>;
  allowedErrorCodes: readonly string[];
}

export function connectionTokenRequestFor(
  audience: string,
  context?: ConnectionTokenContext,
): ConnectionTokenHttpRequest {
  if (!context || context.kind === 'organization') {
    return { path: '/api/auth/connections/token', body: { audience }, allowedErrorCodes: [] };
  }
  if (!context.hostname) throw new Error('Plugin identity token request needs a target host');
  return {
    path: '/api/auth/plugin-identity/token',
    body: {
      audience,
      host: context.hostname,
      ...(context.kind === 'public' && context.releaseId ? { releaseId: context.releaseId } : {}),
    },
    allowedErrorCodes: PLUGIN_IDENTITY_ERROR_CODES,
  };
}

interface CachedConnectionToken {
  token: string;
  usableUntil: number;
}

interface DenialEntry {
  code: string;
  releaseId: string | undefined;
  revision: string | undefined;
  until: number;
}

interface BackoffEntry {
  failure: ConnectionTokenFailureKind;
  code: string;
  attempts: number;
  until: number;
}

interface InvalidationWindow {
  count: number;
  startedAt: number;
}

const EXPIRY_MARGIN_MS = 60_000;
const MAX_TOKEN_CHARS = 32 * 1024;
const MAX_EXPIRES_IN_SECONDS = 1_800;
export const DENIAL_CACHE_MS = 5 * 60_000;
export const BACKOFF_INITIAL_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const INVALIDATION_STORM_LIMIT = 3;
export const INVALIDATION_WINDOW_MS = 60_000;

function kindOf(input: { kind?: ConnectionTokenKind }): ConnectionTokenKind {
  return input.kind ?? 'organization';
}

function cacheKey(input: ConnectionTokenRequest): string {
  const kind = kindOf(input);
  if (kind === 'organization') return `${input.membershipId}\u0000${input.audience}`;
  return [kind, input.membershipId, input.audience, input.hostname ?? '', input.releaseId ?? ''].join('\u0000');
}

function denialKey(input: ConnectionTokenRequest): string {
  return [input.membershipId, input.audience, input.hostname ?? ''].join('\u0000');
}

function readFailure(error: unknown): { status: number | null; code: string | null; retryAt: number | null } {
  if (!error || typeof error !== 'object') return { status: null, code: null, retryAt: null };
  const candidate = error as { statusCode?: unknown; code?: unknown; retryAt?: unknown };
  return {
    status: typeof candidate.statusCode === 'number' ? candidate.statusCode : null,
    code: typeof candidate.code === 'string' ? candidate.code : null,
    retryAt: typeof candidate.retryAt === 'number' ? candidate.retryAt : null,
  };
}

export class ConnectionTokenProvider {
  private readonly cache = new Map<string, CachedConnectionToken>();
  private readonly inflight = new Map<string, { generation: number; promise: Promise<string> }>();
  private readonly denials = new Map<string, DenialEntry>();
  private readonly backoffs = new Map<string, BackoffEntry>();
  private readonly invalidations = new Map<string, InvalidationWindow>();
  private readonly now: () => number;
  private generation = 0;

  constructor(private readonly deps: ConnectionTokenProviderDeps) {
    this.now = deps.now ?? Date.now;
  }

  async getToken(input: ConnectionTokenRequest): Promise<string> {
    const key = cacheKey(input);
    const cached = this.cache.get(key);
    if (cached && this.now() < cached.usableUntil) return cached.token;
    if (cached) this.cache.delete(key);

    const kind = kindOf(input);
    if (kind !== 'organization') this.assertNotBlocked(input, kind);

    const generation = this.generation;
    let entry = this.inflight.get(key);
    if (!entry || entry.generation !== generation) {
      const promise = this.issueAndCache(key, input, generation).finally(() => {
        if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
      });
      entry = { generation, promise };
      this.inflight.set(key, entry);
    }
    return entry.promise;
  }

  invalidate(input: ConnectionTokenRequest): void {
    this.cache.delete(cacheKey(input));
    if (kindOf(input) === 'organization') return;
    const now = this.now();
    const window = this.invalidations.get(input.audience);
    if (!window || now - window.startedAt > INVALIDATION_WINDOW_MS) {
      this.invalidations.set(input.audience, { count: 1, startedAt: now });
      return;
    }
    window.count += 1;
    if (window.count > INVALIDATION_STORM_LIMIT) {
      this.recordFailure(input.audience, 'unauthorized', PLUGIN_IDENTITY_REJECTED_BY_PLUGIN, null);
      this.invalidations.delete(input.audience);
    }
  }

  clearAll(): void {
    this.generation += 1;
    this.cache.clear();
    this.inflight.clear();
    this.denials.clear();
    this.backoffs.clear();
    this.invalidations.clear();
  }

  private assertNotBlocked(input: ConnectionTokenRequest, kind: ConnectionTokenKind): void {
    const now = this.now();
    const key = denialKey(input);
    const denial = this.denials.get(key);
    if (denial) {
      if (
        now >= denial.until ||
        denial.releaseId !== input.releaseId ||
        denial.revision !== input.revision
      ) {
        this.denials.delete(key);
      } else {
        throw new ConnectionTokenError('denied', denial.code, kind, true);
      }
    }
    const backoff = this.backoffs.get(input.audience);
    if (backoff && now < backoff.until) {
      throw new ConnectionTokenError(backoff.failure, backoff.code, kind, true);
    }
  }

  private recordFailure(
    audience: string,
    failure: ConnectionTokenFailureKind,
    code: string,
    retryAt: number | null,
  ): void {
    const now = this.now();
    const attempts = (this.backoffs.get(audience)?.attempts ?? 0) + 1;
    const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * 2 ** (attempts - 1));
    const requested = retryAt !== null ? Math.min(BACKOFF_MAX_MS, Math.max(0, retryAt - now)) : 0;
    this.backoffs.set(audience, {
      failure,
      code,
      attempts,
      until: now + Math.max(exponential, requested),
    });
  }

  private classifyFailure(
    input: ConnectionTokenRequest,
    kind: ConnectionTokenKind,
    error: unknown,
  ): ConnectionTokenError {
    const { status, code, retryAt } = readFailure(error);
    if (status === 403 && isCachedIdentityDenial(code)) {
      this.denials.set(denialKey(input), {
        code,
        releaseId: input.releaseId,
        revision: input.revision,
        until: this.now() + DENIAL_CACHE_MS,
      });
      return new ConnectionTokenError('denied', code, kind);
    }
    if (status === 403) {
      this.recordFailure(input.audience, 'denied', code ?? 'FORBIDDEN', retryAt);
      return new ConnectionTokenError('denied', code ?? 'FORBIDDEN', kind);
    }
    if (status === 401) {
      this.recordFailure(input.audience, 'unauthorized', code ?? 'UNAUTHORIZED', retryAt);
      return new ConnectionTokenError('unauthorized', code ?? 'UNAUTHORIZED', kind);
    }
    if (status === 429) {
      this.recordFailure(input.audience, 'rate-limited', code ?? 'RATE_LIMITED', retryAt);
      return new ConnectionTokenError('rate-limited', code ?? 'RATE_LIMITED', kind);
    }
    const reason = status === 503
      ? (code ?? 'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE')
      : (code ?? 'NETWORK');
    this.recordFailure(input.audience, 'unavailable', reason, retryAt);
    return new ConnectionTokenError('unavailable', reason, kind);
  }

  private async issueAndCache(
    key: string,
    input: ConnectionTokenRequest,
    generation: number,
  ): Promise<string> {
    const kind = kindOf(input);
    const audience = input.audience;
    let issued: IssuedConnectionToken;
    try {
      issued = kind === 'organization'
        ? await this.deps.issue(audience)
        : await this.deps.issue(audience, {
            kind,
            ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
            ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
          });
    } catch (error) {
      if (kind === 'organization' || generation !== this.generation) throw error;
      throw this.classifyFailure(input, kind, error);
    }
    if (
      typeof issued.token !== 'string' ||
      issued.token.length === 0 ||
      issued.token.length > MAX_TOKEN_CHARS ||
      issued.audience !== audience ||
      !Number.isSafeInteger(issued.expiresIn) ||
      issued.expiresIn <= 0 ||
      issued.expiresIn > MAX_EXPIRES_IN_SECONDS
    ) {
      throw new Error('Connection token issuer returned an invalid response');
    }
    if (generation !== this.generation) {
      throw new Error('Connection token request was superseded by an account change');
    }
    this.backoffs.delete(audience);
    this.cache.set(key, {
      token: issued.token,
      usableUntil: this.now() + Math.max(0, issued.expiresIn * 1_000 - EXPIRY_MARGIN_MS),
    });
    return issued.token;
  }
}
