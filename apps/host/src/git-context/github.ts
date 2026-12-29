import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createHostPullRequestReader, type GitlabCredentialReader } from './github-pr-read.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { createHostGitWatcher, type WatchHeadDirectory } from './git-watch.js';
import type { PrStatusResult, SessionPrRefAction } from '@cindy/maker-shared';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { beginGithubConnect } from '../../../desktop/src/main/scheduler-host/webhook/githubConnect.js';
import { checkGhBinary, createGithubSetup, type GithubSetup } from '../../../desktop/src/main/git-context/githubSetup.js';
import { configureManagedGhRoot, exposeInstalledManagedGh, exposeManagedGhOnPath } from '../../../desktop/src/main/git-context/ghBinary.js';
import { getSharedGhCliTokenSource, type GhCliLoginList } from '../../../desktop/src/main/git-context/ghCliTokenSource.js';
import { ghArtifact, GH_VERSION } from '../../../desktop/src/main/git-context/ghArtifact.js';
import { createGithubStar } from '../../../desktop/src/main/git-context/githubStar.js';
import { installTool } from '../../../desktop/src/main/managed-tools/installer.js';
import { githubConnection } from '../../../desktop/src/main/git-context/githubConnection.js';
import { githubInstallationAccess } from '../../../desktop/src/main/git-context/githubInstallationAccess.js';
import { createGithubAppAuthorization, GITHUB_REFRESH_UNSPENT, isGithubUserGrant } from '../../../desktop/src/main/git-context/githubAppAuthorization.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { ghostSecretStorageKey, providerOAuthStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { createPluginLogicalIdentity, pluginInstallStoragePart, pluginNewInstallRelId } from '../../../desktop/src/shared/pluginIdentity.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { managePrRefs } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { GithubAppConnectionState, GithubSetupStartOptions } from '../../../desktop/src/shared/githubSetup.js';
import { RequestNotSentError, ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { hostOutbound } from '../outbound.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { addHostIpcReplyCheck, getHostIpcReplyChecks } from '../ipc-reply-checks.js';
import { limitHostApiResponse, type createHostServerApi, type GithubRotationReceipt } from '../server-api.js';

type Context = Pick<HostIpcHandlerContext, 'owner' | 'signal'>;
type Stamp = Context['owner'];
type Credentials = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'read' | 'write' | 'remove'>
  & Partial<Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'revision'>>;
export interface GithubHostDeps {
  owner(): Stamp;
  isBoundaryPending(): boolean;
  profileHoldGeneration(): number;
  held(): boolean;
  assertWritable(): void;
  credentials?: () => Promise<Credentials>;
  webhookBaseUrl?: () => string | null;
  region?: () => 'cn' | 'global';
  serverApi: ReturnType<typeof createHostServerApi>;
  openExternal(url: string): Promise<void>;
  profileDir: string;
  changed(owner: Stamp): void;
  deviceId?: () => string;
  readGitlabToken?: (host: string) => string | null;
  captureGitlabCredentialReader?: () => GitlabCredentialReader | null;
  watchDirectory?: WatchHeadDirectory;
  headChanged?: Parameters<typeof createHostGitWatcher>[0]['publish'];
  statusChanged?: (owner: Stamp, status: PrStatusResult) => void;
  pullRequestObserved?: Parameters<typeof createHostPullRequestReader>[0]['observed'];
  pullRequestsInvalidated?: () => void;
  readGhToken?: () => ReturnType<ReturnType<typeof getSharedGhCliTokenSource>['readTokenDetailed']>;
  listGhLogins?: () => Promise<GhCliLoginList | null>;
  readGhTokenForLogin?: (login: string) => Promise<string | null>;
  setup?: GithubSetup;
  outbound?: Pick<typeof hostOutbound, 'outboundFetch' | 'guardedOutboundFetch'>;
}

const api = 'https://api.github.com';
const maxResponseBytes = 512 * 1024;
const requestTimeout = 12_000;
const maxTransportErrorDepth = 4;
const unconnectedTransportErrorCodes = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_FAIL',
  'EAI_NODATA',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_VERIFY_FIRST_CERTIFICATE',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

function isUnconnectedTransportError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > maxTransportErrorDepth) return false;
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (candidate instanceof AggregateError) {
    return Array.isArray(candidate.errors)
      && candidate.errors.length > 0
      && candidate.errors.every(entry => isUnconnectedTransportError(entry, depth + 1));
  }
  if (typeof candidate.code === 'string') {
    return unconnectedTransportErrorCodes.has(candidate.code);
  }
  if (candidate.cause !== undefined && candidate.cause !== error) {
    return isUnconnectedTransportError(candidate.cause, depth + 1);
  }
  return false;
}
const githubPlugin = 'cindy-github';
const githubInstance = pluginInstallStoragePart(pluginNewInstallRelId(createPluginLogicalIdentity(null, githubPlugin)));
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sameOwner = (a: Stamp, b: Stamp) => a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
const statusInvalidators = new Set<() => void>();

export function invalidateHostGithubStatuses(): void {
  for (const invalidate of statusInvalidators) invalidate();
}

function readCredential(store: Credentials, key: string) {
  const revision = store.revision?.(key);
  const value = store.read(key);
  const isCurrent = store.revision
    ? () => store.revision!(key) === revision
    : () => store.read(key) === value;
  if (store.revision && !isCurrent()) throw new HostIpcOwnerScopeChangedError();
  return { value, isCurrent };
}

function githubUrl(value: unknown, pathAllowed: RegExp): URL {
  const url = typeof value === 'string' && value.length <= 8192 ? URL.parse(value) : null;
  if (!url || url.origin !== 'https://github.com' || url.username || url.password || !pathAllowed.test(url.pathname)) {
    throwIpcError('INVALID_PARAMS', 'Invalid GitHub connection URL');
  }
  return url;
}

function publicStatus(value: unknown): GithubAppConnectionState {
  if (!value || typeof value !== 'object' || typeof (value as Record<string, unknown>).available !== 'boolean') {
    throwIpcError('PRECONDITION_FAILED', 'GitHub connection status is unavailable');
  }
  const state = value as Record<string, unknown>;
  const repositories = (list: unknown) => Array.isArray(list) ? list.slice(0, 1000).filter(
    (item): item is string => typeof item === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(item),
  ) : undefined;
  return {
    available: state.available === true,
    ...(typeof state.userAuthorization === 'boolean' ? { userAuthorization: state.userAuthorization } : {}),
    ...(state.login === null || (typeof state.login === 'string' && /^[\w-]{1,39}$/.test(state.login))
      ? { login: state.login } : {}),
    repositories: repositories(state.repositories),
    unavailable: repositories(state.unavailable),
  };
}

export function createHostGithubService(deps: GithubHostDeps) {
  const root = path.join(deps.profileDir, 'managed-tools');
  const outbound = deps.outbound ?? hostOutbound;
  const webhookBaseUrl = deps.webhookBaseUrl ?? (() => readAuthEndpoints(deps.region?.() ?? 'global').webhookApiBaseUrl ?? null);
  let opening: Promise<Credentials> | undefined;
  const credentialsForProfile = deps.credentials ?? (() => opening ??= createCredentialStore({
    userDataDir: deps.profileDir,
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
  }).catch(error => { opening = undefined; throw error; }));
  if (!deps.setup) configureManagedGhRoot(root);
  const managedGhReady = deps.setup ? Promise.resolve() : exposeInstalledManagedGh().catch(() => undefined);
  let appAccessGeneration = 0;
  let setupOwner: Stamp | undefined;
  let pending: { close(): void } | undefined;
  const setup = deps.setup ?? createGithubSetup(() => {
    getSharedGhCliTokenSource().invalidate();
    pulls.invalidateStatuses();
    if (setupOwner) deps.changed(setupOwner);
  }, async (signal, update, beforeDispatch) => {
    const artifact = ghArtifact(process.platform, process.arch);
    if (!artifact || !beforeDispatch) throw new Error('unsupported');
    const admitDownload = () => { signal.throwIfAborted(); beforeDispatch(); };
    const binary = await installTool({
      root, artifact, signal,
      assertWritable: admitDownload,
      isUrlAllowed(value) {
        const url = URL.parse(value);
        return !!url && ['https://github.com', 'https://release-assets.githubusercontent.com',
          'https://objects.githubusercontent.com'].includes(url.origin) && !url.username && !url.password;
      },
      request: (url, init) => outbound.guardedOutboundFetch(url, init, admitDownload, undefined, admitDownload),
      onProgress: ({ status, download }) => update({ phase: status, percent: download.percent ?? undefined, download }),
      validate: (executable) => checkGhBinary(executable, GH_VERSION, signal),
    });
    admitDownload();
    exposeManagedGhOnPath(root, binary);
    return binary;
  });

  function admit(ctx: Context, write = false) {
    const hold = deps.profileHoldGeneration();
    const base = webhookBaseUrl();
    const checkOwner = () => {
      if (!sameOwner(ctx.owner, deps.owner()) || deps.isBoundaryPending() || webhookBaseUrl() !== base) {
        throw new HostIpcOwnerScopeChangedError();
      }
      if (!ctx.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Sign in to Cindy to use GitHub');
    };
    const check = () => {
      ctx.signal.throwIfAborted();
      checkOwner();
    };
    const checkWriteBoundary = () => {
      deps.assertWritable();
      if (hold !== deps.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'The profile changed during the GitHub operation');
      }
    };
    const checkWrite = () => { check(); checkWriteBoundary(); };
    const ready = write ? checkWrite : check;
    ready();
    const ownerPrefix = ownerStoragePrefix(ctx.owner.dataOwnerId!);
    const secretKey = base ? ownerPrefix + providerOAuthStorageKey('cindy-github-app-' + digest(base)) : null;

    async function webhook<T>(
      method: string, route: string, body?: unknown,
      rotation?: { beforeDispatch: () => void; settle: (receipt: GithubRotationReceipt) => void },
    ): Promise<T> {
      if (!base) throwIpcError('PRECONDITION_FAILED', 'GitHub App service is unavailable');
      try {
        return await deps.serverApi<T>('/api/v1' + route, {
          baseUrl: base, method, body,
          signal: rotation ? undefined : ctx.signal,
          beforeDispatch: rotation?.beforeDispatch ?? (method === 'GET' ? check : checkWrite),
          settleGithubRotation: rotation?.settle,
          timeoutMs: requestTimeout, maxResponseBytes, cache: 'no-store', redactErrorDetails: true,
          logLabel: '/api/v1/github', skipAutoRefresh: true, skipSessionInvalidation: true,
          allowedRedactedErrorCodes: rotation ? ['GITHUB_AUTHORIZATION_EXPIRED', 'TOKEN_EXPIRED'] : undefined,
        });
      } catch (error) {
        if (error instanceof RequestNotSentError) throw error.cause;
        throw error;
      }
    }

    async function authorization() {
      if (!secretKey) throwIpcError('PRECONDITION_FAILED', 'GitHub App service is unavailable');
      const credentials = await credentialsForProfile();
      check();
      const lockPath = path.join(deps.profileDir, 'safe-storage', 'github-app-locks',
        digest(ctx.owner.dataOwnerId + ':' + base) + '.lock');
      const read = () => credentials.read(secretKey);
      let rotationDispatched = false;
      const store = createGithubAppAuthorization({
        scope: () => JSON.stringify(deps.owner()),
        read,
        write: value => { checkWrite(); credentials.write(secretKey, value); return true; },
        remove: () => { checkWrite(); credentials.remove(secretKey); return true; },
        settleRotation(expected, value) {
          if (!rotationDispatched || read() !== expected) return false;
          credentials.write(secretKey, value);
          return true;
        },
        async lock(work) {
          checkWrite();
          await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
          checkWrite();
          return withCrossProcessLock(lockPath, { label: 'GitHub authorization', waitMs: 3000, beforeAttempt: checkWrite }, status => {
            checkWrite();
            if (!status.held) throwIpcError('PRECONDITION_FAILED', 'GitHub credentials are busy');
            return work();
          });
        },
        async refresh(credential, markDispatched, settleReceipt) {
          if (!markDispatched || !settleReceipt) throw new Error('GITHUB_ROTATION_ADMISSION_REQUIRED');
          await webhook('POST', '/github/user-token/refresh', credential, {
            beforeDispatch() {
              checkWrite();
              markDispatched();
              rotationDispatched = true;
            },
            settle(receipt) {
              if (receipt.ok) {
                settleReceipt(receipt.value);
                return;
              }
              const { error } = receipt;
              if (error instanceof ServerApiError) {
                if (error.statusCode === 401 && error.code === 'TOKEN_EXPIRED')
                  return settleReceipt(GITHUB_REFRESH_UNSPENT);
                if (error.statusCode === 400 && error.code === 'GITHUB_AUTHORIZATION_EXPIRED')
                  return settleReceipt(null);
                if (error.statusCode === 0 && isUnconnectedTransportError(receipt.transportError))
                  return settleReceipt(GITHUB_REFRESH_UNSPENT);
              }
              throw error;
            },
          });
        },
        changed: () => {
          appAccessGeneration++;
          getSharedGhCliTokenSource().invalidate();
          pulls.invalidateStatuses();
          watches.pause();
          watches.resume();
          deps.changed(ctx.owner);
        },
        now: Date.now,
      });
      return { read, store, credentials, key: secretKey };
    }

    async function readApp(attest?: (isCurrent: () => boolean) => void, allowRefresh = true) {
      if (!secretKey) return null;
      const { read, store, credentials, key } = await authorization();
      check();
      const grant = attest ? readCredential(credentials, key) : undefined;
      const raw = grant ? grant.value : read();
      if (!raw) return null;
      const value: unknown = JSON.parse(raw);
      if (!isGithubUserGrant(value)) throw new Error('GITHUB_INVALID_USER_GRANT');
      const useGrant = () => {
        if (grant) attest?.(grant.isCurrent);
        return value.accessToken;
      };
      if (value.expiresAt > Date.now() + 120_000) return useGrant();
      if (!allowRefresh || deps.held() || hold !== deps.profileHoldGeneration()) {
        if (value.expiresAt > Date.now()) return useGrant();
        if ((value as { refreshPending?: unknown }).refreshPending === true) {
          throw new Error('GITHUB_AUTHORIZATION_REFRESH_PENDING');
        }
        if ('recovery' in value) throw new Error('GITHUB_AUTHORIZATION_REFRESH_FAILED');
        return null;
      }
      const token = await store.readToken();
      if (attest && token) {
        const current = readCredential(credentials, key);
        const row: unknown = current.value ? JSON.parse(current.value) : null;
        if (!isGithubUserGrant(row) || row.accessToken !== token) throw new HostIpcOwnerScopeChangedError();
        attest(current.isCurrent);
      }
      return token;
    }

    async function readGh(fresh = true) {
      const read = deps.readGhToken ?? (() => {
        const source = getSharedGhCliTokenSource();
        if (fresh) source.invalidate();
        return source.readTokenDetailed();
      });
      const result = await read();
      check();
      return result;
    }

    async function readFallback(attest?: (isCurrent: () => boolean) => void) {
      const credentials = await credentialsForProfile();
      check();
      for (const instance of [githubInstance, githubPlugin]) {
        const key = ownerPrefix + ghostSecretStorageKey(instance, 'github_pat');
        if (!attest) {
          const token = credentials.read(key);
          if (token !== null) return token;
          continue;
        }
        const credential = readCredential(credentials, key);
        if (credential.value !== null) {
          attest(credential.isCurrent);
          return credential.value;
        }
      }
      return null;
    }

    const scopedFetch = (origin: string, maxBytes: number, checkAdmission: () => void,
      options: { redirect?: 'manual' | 'error'; shared?: boolean; workSignal?: AbortSignal } = {}): typeof fetch => async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, origin);
      if (url.origin !== origin || url.username || url.password) throw new Error('INVALID_GIT_ORIGIN');
      const signal = AbortSignal.any([AbortSignal.timeout(requestTimeout),
        ...(options.workSignal ? [options.workSignal] : options.shared ? [] : [ctx.signal]),
        ...(init?.signal ? [init.signal] : [])]);
      signal.throwIfAborted();
      const response = await outbound.outboundFetch(url, { ...init, signal, redirect: options.redirect ?? 'error' }, () => {
        signal.throwIfAborted();
        checkAdmission();
      });
      return limitHostApiResponse(response, maxBytes);
    };
    const fetchGithub = scopedFetch(api, maxResponseBytes, ready);
    const status = async () => {
      if (!base) return { available: false };
      try { return publicStatus(await webhook('GET', '/github')); }
      catch (error) {
        if (error instanceof ServerApiError && error.statusCode === 404) return { available: false };
        throw error;
      }
    };
    return { base, check, checkOwner, checkWrite, checkWriteBoundary, webhook, authorization, readApp, readGh, readFallback, fetchGithub, scopedFetch, status };
  }

  async function star(ctx: Context, write: boolean) {
    const op = admit(ctx, write);
    const actions = createGithubStar({
      owner: () => ctx.owner.dataOwnerId,
      async readToken() {
        const gh = await op.readGh();
        return (gh.ok ? gh.token : null) ?? await op.readApp().catch(() => null) ?? await op.readFallback();
      },
      fetch: op.fetchGithub,
    });
    const result = await (write ? actions.star() : actions.check());
    if (write && result === null) op.checkWrite();
    else op.check();
    return result;
  }

  const pulls = createHostPullRequestReader({
    deviceId: deps.deviceId ?? (() => 'local'),
    listGhLogins: deps.listGhLogins ?? (() => getSharedGhCliTokenSource().listLogins()),
    readGhTokenForLogin: deps.readGhTokenForLogin ?? (login => getSharedGhCliTokenSource().readTokenForLogin(login)),
    readGitlabToken: deps.readGitlabToken,
    captureGitlabCredentialReader: deps.captureGitlabCredentialReader,
    statusChanged: deps.statusChanged,
    observed: deps.pullRequestObserved,
    invalidated: deps.pullRequestsInvalidated,
    capture(ctx, github) {
      const op = admit(ctx);
      const generation = github ? appAccessGeneration : null;
      const generationIsCurrent = () => generation === null || generation === appAccessGeneration;
      if (github) addHostIpcReplyCheck(ctx, generationIsCurrent);
      const maxPullResponseBytes = 8 * 1024 * 1024;
      let githubCredential: (() => boolean) | undefined;
      const attestGithub = (isCurrent: () => boolean) => {
        githubCredential = isCurrent;
        addHostIpcReplyCheck(ctx, isCurrent);
      };
      const checkGithub = () => {
        op.checkOwner();
        if (!generationIsCurrent() || (githubCredential && !githubCredential())) throw new HostIpcOwnerScopeChangedError();
      };
      const unavailable = (error: unknown) => {
        if (error instanceof HostIpcOwnerScopeChangedError) throw error;
        return null;
      };
      return {
        key: JSON.stringify([ctx.owner, op.base, generation]),
        held: deps.held(),
        isHeld: () => deps.held(),
        holdGeneration: deps.profileHoldGeneration(),
        check: op.checkOwner,
        checkGithub,
        checkWrite() { checkGithub(); op.checkWriteBoundary(); },
        async readToken(allowRefresh) {
          const gh = await op.readGh(false);
          if (gh.ok) return { ...gh, source: 'gh-cli' as const };
          const app = (await op.readApp(attestGithub, allowRefresh).catch(unavailable))?.trim();
          if (app) return { ok: true as const, token: app, source: 'github-app' as const };
          const pat = (await op.readFallback(attestGithub).catch(unavailable))?.trim();
          return pat ? { ok: true as const, token: pat, source: 'plugin-pat' as const } : gh;
        },
        fetchGithub: op.scopedFetch(api, maxPullResponseBytes, checkGithub, { shared: true }),
        fetchGitlab: (origin, workSignal, isCurrent) => op.scopedFetch(origin, maxPullResponseBytes, () => {
          op.checkOwner();
          if (isCurrent && !isCurrent()) throw new HostIpcOwnerScopeChangedError();
        }, { redirect: 'manual', workSignal }),
      };
    },
  });
  statusInvalidators.add(() => pulls.invalidateStatuses());

  function captureReplyScope(channel: string) {
    const credentialScoped = [
      'git-context:github-app:access', 'git-context:github-read', 'git-context:github-item:resolve',
      'git-context:pr-refs:manage', 'git-context:watch', 'git-context:unwatch',
    ].includes(channel);
    return credentialScoped ? captureReplyIdentity(webhookBaseUrl, () => appAccessGeneration)
      : captureReplyIdentity(webhookBaseUrl);
  }
  const watches = createHostGitWatcher({
    owner: deps.owner, boundaryPending: deps.isBoundaryPending, held: deps.held, watchDirectory: deps.watchDirectory,
    captureScope: () => captureReplyScope('git-context:watch'),
    publish: (stream, owner, change) => deps.headChanged?.(stream, owner, change),
  });

  return {
    managedGhReady,
    pulls,
    captureReplyScope,
    watches,
    watch(ctx: HostIpcHandlerContext, stream: string, directory: string, enabled: boolean) {
      admit(ctx);
      return watches.change(ctx, stream, directory, enabled);
    },
    async manageRefs(ctx: Context, { sessionId, ...operation }: { sessionId: string } & (SessionPrRefAction | { action: 'list' })) {
      const write = operation.action !== 'list';
      const op = admit(ctx, write);
      const client = getCurrentDbClientSnapshot();
      if (!client || client.userId !== ctx.owner.dataOwnerId) throwIpcError('PERMISSION_DENIED', 'No active account owns this request');
      const scopeIsCurrent = captureReplyScope('git-context:pr-refs:manage');
      const check = () => {
        if (!scopeIsCurrent() || client !== getCurrentDbClientSnapshot()) throw new HostIpcOwnerScopeChangedError();
        op.check();
        for (const isCurrent of getHostIpcReplyChecks(ctx) ?? []) {
          if (!isCurrent()) throw new HostIpcOwnerScopeChangedError();
        }
      };
      const refs = await managePrRefs(sessionId, operation as SessionPrRefAction | { action: 'list' }, async ref => {
        const [status] = await pulls.statuses(ctx, [ref], undefined);
        check();
        if (!status?.ok) throwIpcError(status?.reason === 'not-found' ? 'NOT_FOUND' : 'PRECONDITION_FAILED',
          status?.reason === 'glab-missing' || status?.reason === 'glab-not-logged-in'
            ? status.reason : 'Unable to verify PR or MR');
      }, 'ui', check, op.checkWrite);
      return refs.map(row => ({ ...row, pinned: Boolean(row.pinned), manuallyAdded: Boolean(row.manuallyAdded) }));
    },
    cancelBackground() {
      pending?.close();
      pending = undefined;
      void setup.cancel();
    },
    async appAccess(ctx: Context) {
      const op = admit(ctx);
      const generation = appAccessGeneration;
      return githubInstallationAccess(op.readApp, op.fetchGithub, () => {
        try { op.check(); return generation === appAccessGeneration; } catch { return false; }
      }, { maxPages: 2, maxInstallations: 100, repositoryCountSignal: AbortSignal.timeout(16_000) });
    },
    async connection(ctx: Context) {
      const op = admit(ctx);
      const gh = await op.readGh();
      const result = await githubConnection({ readGh: async () => gh.ok ? gh.token : null,
        readApp: op.readApp, readFallback: () => op.readFallback().catch(() => null), fetch: op.fetchGithub });
      return result.status === 'missing' && !gh.ok && ['gh-timeout', 'gh-exec-failed'].includes(gh.reason)
        ? { status: 'network' as const, source: 'gh-cli' as const } : result;
    },
    async readLocalToken(ctx: Context): Promise<string | null> {
      if (!ctx.owner.dataOwnerId || ctx.owner.dataOwnerId === LOCAL_DATA_OWNER_ID) {
        const hold = deps.profileHoldGeneration();
        const base = webhookBaseUrl();
        const checkLocal = () => {
          ctx.signal.throwIfAborted();
          if (!sameOwner(ctx.owner, deps.owner()) || deps.isBoundaryPending() || webhookBaseUrl() !== base) {
            throw new HostIpcOwnerScopeChangedError();
          }
          deps.assertWritable();
          if (hold !== deps.profileHoldGeneration()) {
            throwIpcError('PRECONDITION_FAILED', 'The profile changed during the GitHub operation');
          }
        };
        checkLocal();
        const read = deps.readGhToken ?? (() => {
          const source = getSharedGhCliTokenSource();
          source.invalidate();
          return source.readTokenDetailed();
        });
        const gh = await read();
        checkLocal();
        return gh.ok && gh.token ? gh.token : null;
      }
      const op = admit(ctx, true);
      const gh = await op.readGh();
      op.checkWrite();
      if (gh.ok && gh.token) return gh.token;
      const appToken = await op.readApp(undefined, !deps.held()).catch(() => null);
      op.checkWrite();
      if (appToken) return appToken;
      const fallback = await op.readFallback().catch(() => null);
      op.checkWrite();
      return fallback;
    },
    starCheck: (ctx: Context) => star(ctx, false),
    starAdd: (ctx: Context) => star(ctx, true),
    appStatus: (ctx: Context) => admit(ctx).status(),
    async appConnect(ctx: Context) {
      const op = admit(ctx, true);
      pending?.close();
      const controller = new AbortController();
      const signal = AbortSignal.any([ctx.signal, controller.signal]);
      const callback = admit({ ...ctx, signal }, true);
      const ticket = { close() { controller.abort(); } };
      pending = ticket;
      let attempt: Awaited<ReturnType<typeof beginGithubConnect>> | undefined;
      try {
        const status = await op.status();
        if (!status.available) throwIpcError('PRECONDITION_FAILED', 'GitHub App service is unavailable');
        attempt = await beginGithubConnect({
          start: input => callback.webhook('POST', '/github/connect', input),
          complete: input => callback.webhook('POST', '/github/connect/complete', {
            ...input, ...(status.userAuthorization ? { includeUserToken: true } : {}),
          }),
          isCurrent() {
            try { callback.checkWrite(); return true; } catch { return false; }
          },
          async onConnected(grant) {
            if (status.userAuthorization) await (await callback.authorization()).store.save(grant);
            else deps.changed(ctx.owner);
          },
        });
        signal.addEventListener('abort', attempt.close, { once: true });
        callback.checkWrite();
        await deps.openExternal(githubUrl(attempt.url, /^\/login\/oauth\/authorize$/).href);
        callback.checkWrite();
        return { opened: true };
      } catch (error) {
        attempt?.close();
        ticket.close();
        if (pending === ticket) pending = undefined;
        op.checkWrite();
        throw error;
      }
    },
    async appInstall(ctx: Context) {
      const op = admit(ctx, true);
      const result = await op.webhook<{ installUrl?: unknown }>('GET', '/github');
      const url = githubUrl(result?.installUrl, /^\/apps\/[a-z0-9-]+\/installations\/new$/);
      op.checkWrite();
      await deps.openExternal(url.href);
      return { opened: true };
    },
    async appDisconnect(ctx: Context) {
      const op = admit(ctx, true);
      pending?.close();
      pending = undefined;
      const { store } = await op.authorization();
      await store.clear(() => op.webhook<void>('DELETE', '/github'));
      return op.status();
    },
    setupStatus(ctx: Context) {
      admit(ctx);
      return setupOwner && sameOwner(setupOwner, ctx.owner) ? setup.snapshot() : { phase: 'idle' as const };
    },
    async setupStart(ctx: Context, options: GithubSetupStartOptions) {
      const op = admit(ctx, true);
      if (setupOwner && !sameOwner(setupOwner, ctx.owner)) await setup.cancel();
      op.checkWrite();
      setupOwner = ctx.owner;
      return setup.start(options, ctx.signal, op.checkWrite);
    },
    async setupCancel(ctx: Context) {
      admit(ctx);
      return setupOwner && sameOwner(setupOwner, ctx.owner) ? setup.cancel() : { phase: 'idle' as const };
    },
  };
}
