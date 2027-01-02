import {
  browserProxyRouteKey,
  createWindowsChromeProxyGuard,
  ManagedChromeOwnershipError,
  parseBrowserProxyServer,
  redactBrowserProxyRoute,
  redactBrowserProxyText,
  type BrowserControlRequest,
  type BrowserControlResult,
  type BrowserProxyRoute,
} from '@cindy/browser-control-runtime';

import type {
  BackendRequest,
  BackendResult,
  BackendRuntimeShape,
  BrowserBackend,
  BrowserBackendCallOptions,
} from './types.js';
import {
  BrowserProxyAuthCoordinator,
  closeAdoptedManagedBrowser,
  isManagedBrowserGone,
} from './proxy-auth.js';
import type { ExternalLinkHandoff } from './external-link-handoff.js';

interface BackendLogger {
  warn(message: string, ...args: unknown[]): void;
}

type MaybeLazy<T> = T | (() => T);

export interface ExternalChromeBackendOptions {
  createRuntime?: (route: BrowserProxyRoute) => BackendRuntimeShape;
  cdpHttpUrl?: MaybeLazy<string>;
  managedUserDataDir?: MaybeLazy<string | undefined>;
  managedProfileName?: MaybeLazy<string | undefined>;
  createProxyAuth?: (
    route: BrowserProxyRoute,
    logger: BackendLogger,
    onFailure: (error?: ManagedChromeOwnershipError) => void,
  ) => Pick<BrowserProxyAuthCoordinator, 'start' | 'dispose'>;
  closeAdoptedBrowser?: (cdpHttpUrl: string, expectedUserDataDir: string) => Promise<boolean>;
  terminateManagedPortOwner?: (params: {
    cdpHttpUrl: string;
    cdpPort: number;
    userDataDir: string;
  }) => Promise<boolean>;
  isBrowserGone?: (cdpHttpUrl: string, managedUserDataDir?: string) => Promise<boolean>;
  createLinkHandoff?: (isAgentOpeningTab: () => boolean) => Pick<ExternalLinkHandoff, 'ensure' | 'dispose'>;
}

const AGENT_TAB_OPEN_GRACE_MS = 1_000;

function invalidRequest(action: BrowserControlRequest['action'], message: string): BrowserControlResult {
  return {
    ok: false,
    action,
    errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    message,
  };
}

function actionWithProxy(result: BrowserControlResult, route: BrowserProxyRoute | undefined): BrowserControlResult {
  const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
    ? { ...(result.data as Record<string, unknown>), proxy: redactBrowserProxyRoute(route) }
    : { proxy: redactBrowserProxyRoute(route) };
  return { ...result, data };
}

function mentionsUntornDownBrowser(message: unknown): boolean {
  return typeof message === 'string' && message.includes('could not be torn down');
}

function isTransientVerificationFailure(result: BrowserControlResult): boolean {
  return !result.ok && result.status === 503 && result.errorCode === 'BROWSER_RUNTIME_UNAVAILABLE';
}

function runningState(result: BrowserControlResult): 'running' | 'stopped' | 'unknown' {
  if (!result.ok) return 'unknown';
  const running = (result.data as { running?: unknown } | undefined)?.running;
  if (running === true) return 'running';
  if (running === false) return 'stopped';
  return 'unknown';
}

function isRunning(result: BrowserControlResult): boolean {
  return runningState(result) === 'running';
}

type Liveness = 'running' | 'gone' | 'unproven';

export class ExternalChromeBackend implements BrowserBackend {
  readonly kind = 'external' as const;
  private runtime: BackendRuntimeShape;
  private route: BrowserProxyRoute | undefined;
  private auth: Pick<BrowserProxyAuthCoordinator, 'start' | 'dispose'> | undefined;
  private transition: Promise<void> = Promise.resolve();
  private used = false;
  private routeBlocked = false;
  private windowsHandoffRevoked = false;
  private forceDirectOnReset = false;
  private runtimeRoute: BrowserProxyRoute = { mode: 'direct' };
  private implicitLaunch: 'next' | 'pending' | undefined;
  private routeBlockedByUnprovenLiveness = false;
  private lifecycle: 'active' | 'inactive' | 'quitting' = 'active';
  private readonly linkHandoff: Pick<ExternalLinkHandoff, 'ensure' | 'dispose'> | undefined;
  private tabOpensInFlight = 0;
  private lastTabOpenEndedAt = Number.NEGATIVE_INFINITY;

  constructor(
    runtime: BackendRuntimeShape,
    private readonly logger: BackendLogger,
    private readonly options: ExternalChromeBackendOptions = {},
  ) {
    this.runtime = runtime;
    this.linkHandoff = options.createLinkHandoff?.(() => (
      this.tabOpensInFlight > 0 || Date.now() - this.lastTabOpenEndedAt < AGENT_TAB_OPEN_GRACE_MS
    ));
    this.linkHandoff?.ensure();
  }

  private resolveCdpHttpUrl(): string {
    const value = this.options.cdpHttpUrl;
    if (typeof value === 'function') return value();
    return value ?? 'http://127.0.0.1:18800';
  }

  private resolveManagedUserDataDir(): string | undefined {
    const value = this.options.managedUserDataDir;
    if (typeof value === 'function') return value();
    return value;
  }

  private resolveManagedProfileName(): string | undefined {
    const value = this.options.managedProfileName;
    const name = typeof value === 'function' ? value() : value;
    return name?.trim() || undefined;
  }

  async call(request: BackendRequest, options?: BrowserBackendCallOptions): Promise<BackendResult> {
    if (this.lifecycle !== 'active' && request.action !== 'stop') {
      return this.withBackendIdentity(request, {
        ok: false,
        action: request.action,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: 'managed browser is shutting down; new calls are not accepted',
      });
    }
    let shouldEnsureHandoff = request.action !== 'stop';
    const result = await this.enqueue(() =>
      this.trackTabOpen(request, async () => {
        options?.assertBeforeStart?.();
        const res = await this.handleCall(request, options);
        if (
          (request.action === 'status' && !isRunning(res))
          || (request.action === 'start' && !res.ok)
        ) {
          shouldEnsureHandoff = false;
        }
        return res;
      }),
    );
    if (this.lifecycle === 'active' && shouldEnsureHandoff) {
      this.linkHandoff?.ensure();
    }
    return this.withBackendIdentity(request, result);
  }

  private async trackTabOpen(request: BackendRequest, operation: () => Promise<BackendResult>): Promise<BackendResult> {
    if (request.action !== 'open') return operation();
    this.tabOpensInFlight += 1;
    try {
      return await operation();
    } finally {
      this.tabOpensInFlight -= 1;
      this.lastTabOpenEndedAt = Date.now();
    }
  }

  private withBackendIdentity(request: BackendRequest, result: BackendResult): BackendResult {
    if (request.action !== 'status') return result;
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    return { ...result, data: { ...data, backend: this.kind } };
  }

  activate(): void {
    if (this.lifecycle === 'inactive') this.lifecycle = 'active';
  }

  beginQuiescence(): void {
    this.lifecycle = 'quitting';
  }

  async dispose(): Promise<void> {
    if (this.lifecycle === 'active') this.lifecycle = 'inactive';
    this.linkHandoff?.dispose();
    return this.enqueue(async () => {
      try {
        if (!this.used) return;
        const stopped = await this.stopBrowser({ action: 'stop' });
        if (!stopped.ok) {
          this.logger.warn('managed browser stop during dispose failed', {
            errorCode: stopped.errorCode,
            message: redactBrowserProxyText(stopped.message ?? ''),
          });
        }
      } catch (err) {
        this.routeBlocked = true;
        this.logger.warn('managed browser stop during dispose threw', redactBrowserProxyText(err));
      } finally {
        this.linkHandoff?.dispose();
        this.runtime.dispose?.();
      }
    });
  }

  getEffectiveProxy(): ReturnType<typeof redactBrowserProxyRoute> {
    return redactBrowserProxyRoute(this.route);
  }

  private async handleCall(request: BackendRequest, options?: BrowserBackendCallOptions): Promise<BackendResult> {
    if (
      (request.proxyServer !== undefined || request.proxyAllowedHostnames !== undefined)
      && request.action !== 'start'
    ) {
      return invalidRequest(
        request.action,
        'proxyServer and proxyAllowedHostnames are only valid for action=start',
      );
    }

    const readOnly = request.action === 'status' || request.action === 'doctor';
    const transientBlock = this.routeBlocked && this.routeBlockedByUnprovenLiveness;
    if (
      request.action !== 'stop'
      && (this.windowsHandoffRevoked || (
        this.routeBlocked && !readOnly && !(transientBlock && request.action === 'start')
      ))
    ) {
      return {
        ok: false,
        action: request.action,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        ...(this.windowsHandoffRevoked ? { status: 409 } : {}),
        message: this.windowsHandoffRevoked
          ? 'Windows Chrome route ownership was lost; stop it before retrying'
          : 'managed browser route is unknown after a failed restart; stop it before retrying',
      };
    }

    if (request.action === 'start') {
      let requested: BrowserProxyRoute;
      try {
        requested = parseBrowserProxyServer(
          request.proxyServer,
          request.proxyAllowedHostnames,
        );
      } catch (err) {
        return invalidRequest(request.action, redactBrowserProxyText(err));
      }
      return this.startInRoute(requested, options?.assertBeforeStart);
    }
    if (request.action === 'stop') {
      return this.stopBrowser(request);
    }

    let mayOwnImplicitLaunch = false;
    if (this.route === undefined && !readOnly) {
      const pendingStatus = this.implicitLaunch === 'pending'
        ? await this.runtime.call({ action: 'status' })
        : undefined;
      if (pendingStatus) {
        if (await this.revokeRouteOnOwnershipError(pendingStatus) || !pendingStatus.ok) {
          return actionWithProxy({ ...pendingStatus, action: request.action }, undefined);
        }
        this.attributeImplicitLaunch(pendingStatus);
      }
      mayOwnImplicitLaunch = !this.route && (
        this.implicitLaunch === 'next' || (await this.resolveLiveness(pendingStatus)) === 'gone'
      );
      if (!this.route && !mayOwnImplicitLaunch) {
        return {
          ok: false,
          action: request.action,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'managed browser route is unknown for a running browser; start or stop it before other actions',
        };
      }
    }

    const guard = options?.assertBeforeStart;
    const result = guard && !readOnly
      ? await this.runtime.call(this.withoutProxy(request), { assertBeforeStart: guard })
      : await this.runtime.call(this.withoutProxy(request));
    if (typeof result.status === 'number') this.used = true;
    if (await this.revokeRouteOnOwnershipError(result)) return actionWithProxy(result, undefined);
    if (isTransientVerificationFailure(result)) {
      if (mayOwnImplicitLaunch) this.implicitLaunch = 'pending';
      return actionWithProxy(result, this.routeBlocked ? undefined : this.route);
    }
    if (this.routeBlocked && !readOnly) {
      return {
        ok: false,
        action: request.action,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: 'managed browser route became untrusted during this call; stop it before retrying',
      };
    }
    if (this.route === undefined && mayOwnImplicitLaunch) {
      const status = runningState(result) === 'running'
        ? result
        : await this.runtime.call({ action: 'status' });
      if (await this.revokeRouteOnOwnershipError(status)) {
        return actionWithProxy({ ...status, action: request.action }, undefined);
      }
      if (isTransientVerificationFailure(status)) {
        this.implicitLaunch = 'pending';
      } else {
        this.attributeImplicitLaunch(status);
      }
    }
    if (request.action === 'status') {
      if (this.implicitLaunch === 'pending') {
        const profile = request.profile?.trim();
        if (profile && profile !== this.resolveManagedProfileName()) return actionWithProxy(result, undefined);
        if (result.ok) this.attributeImplicitLaunch(result);
      }
      const liveness = await this.resolveLiveness(result);
      if (liveness === 'running') {
        if (this.routeBlockedByUnprovenLiveness && this.route) {
          this.routeBlocked = false;
          this.routeBlockedByUnprovenLiveness = false;
        }
        return actionWithProxy(result, this.routeBlocked ? undefined : this.route);
      }
      if (liveness === 'gone') {
        await this.disposeAuth();
        this.resetStoppedRuntime();
        return actionWithProxy(result, undefined);
      }
      if (this.route) {
        if (!this.routeBlocked) {
          this.routeBlockedByUnprovenLiveness = true;
        }
        this.routeBlocked = true;
        return actionWithProxy(result, this.route);
      }
      return actionWithProxy(result, undefined);
    }
    if (!result.ok && mentionsUntornDownBrowser(result.message)) {
      this.routeBlocked = true;
      this.routeBlockedByUnprovenLiveness = false;
      if (process.platform === 'win32' && mayOwnImplicitLaunch) return result;
      try {
        const stopped = await this.stopBrowser({ action: 'stop' });
        if (!stopped.ok) {
          this.logger.warn('browser teardown after popup containment failure could not be verified');
        }
      } catch (err) {
        this.logger.warn(
          'browser teardown after popup containment failure threw',
          redactBrowserProxyText(err),
        );
      }
    }
    return result;
  }

  private attributeImplicitLaunch(status: BackendResult): void {
    const pid = (status.data as { pid?: unknown } | undefined)?.pid;
    if (isRunning(status) && (process.platform !== 'win32' || (typeof pid === 'number' && pid > 0))) {
      this.route = this.runtimeRoute;
      this.used = true;
    }
    if (this.route || process.platform === 'win32' || this.implicitLaunch === 'pending') {
      this.implicitLaunch = undefined;
    }
  }

  private async startInRoute(
    requested: BrowserProxyRoute,
    assertBeforeStart?: () => void,
  ): Promise<BackendResult> {
    assertBeforeStart?.();
    const requestedKey = browserProxyRouteKey(requested);
    const currentStatus = await this.runtime.call({ action: 'status' });
    if (typeof currentStatus.status === 'number') this.used = true;
    if (await this.revokeRouteOnOwnershipError(currentStatus)) {
      return actionWithProxy({ ...currentStatus, action: 'start' }, undefined);
    }
    if (isTransientVerificationFailure(currentStatus) || (this.implicitLaunch === 'pending' && !currentStatus.ok)) {
      return actionWithProxy(
        { ...currentStatus, action: 'start' },
        this.routeBlocked ? undefined : this.route,
      );
    }
    assertBeforeStart?.();
    if (this.implicitLaunch === 'pending') this.attributeImplicitLaunch(currentStatus);
    const state = runningState(currentStatus);
    const sameRoute = this.route && browserProxyRouteKey(this.route) === requestedKey;
    const hardBlocked = this.routeBlocked && !this.routeBlockedByUnprovenLiveness;
    const sameRouteAlive = sameRoute
      && !hardBlocked
      && (state === 'running' || (await this.resolveLiveness(currentStatus)) !== 'gone');
    if (sameRouteAlive) {
      assertBeforeStart?.();
      if (this.routeBlockedByUnprovenLiveness) {
        this.routeBlocked = false;
        this.routeBlockedByUnprovenLiveness = false;
      }
      return actionWithProxy({
        ok: true,
        action: 'start',
        status: currentStatus?.status ?? 200,
        data: currentStatus?.data,
      }, this.route);
    }

    const processMayExist = state !== 'stopped'
      || (!this.route && (await this.resolveLiveness(currentStatus)) !== 'gone');

    assertBeforeStart?.();
    if (processMayExist && !this.route) {
      const cdpHttpUrl = this.resolveCdpHttpUrl();
      const expectedUserDataDir = this.resolveManagedUserDataDir();
      if (!expectedUserDataDir) {
        return {
          ok: false,
          action: 'start',
          errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
          message: 'cannot apply browser proxy route because the pre-existing browser identity cannot be verified',
        };
      }
      assertBeforeStart?.();
      const closed = await (this.options.closeAdoptedBrowser ?? closeAdoptedManagedBrowser)(
        cdpHttpUrl,
        expectedUserDataDir,
      );
      if (!closed) {
        assertBeforeStart?.();
        const terminated = await this.terminateManagedPortOwner();
        if (!terminated) {
          return {
            ok: false,
            action: 'start',
            errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
            message: 'cannot apply browser proxy route because the pre-existing managed browser could not be stopped',
          };
        }
      }
      this.linkHandoff?.dispose();
      await this.disposeAuth();
      this.route = undefined;
    } else if (processMayExist || this.route) {
      assertBeforeStart?.();
      const stopped = await this.stopCurrentRuntime();
      if (!stopped.ok) return { ...stopped, action: 'start' };
      this.linkHandoff?.dispose();
    }

    assertBeforeStart?.();
    const createRuntime = this.options.createRuntime;
    if (!createRuntime) {
      if (requested.mode === 'proxied') {
        return invalidRequest('start', 'the active browser backend cannot apply proxyServer');
      }
      return invalidRequest('start', 'managed browser runtime factory is unavailable');
    }

    let nextRuntime: BackendRuntimeShape;
    try {
      nextRuntime = createRuntime(requested);
    } catch (err) {
      this.resetStoppedRuntime();
      return {
        ok: false,
        action: 'start',
        errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
        message: redactBrowserProxyText(err),
      };
    }
    assertBeforeStart?.();
    const previousRuntime = this.runtime;
    const previousRuntimeRoute = this.runtimeRoute;
    this.runtime = nextRuntime;
    this.runtimeRoute = requested;
    this.implicitLaunch = undefined;
    this.route = undefined;
    this.used = true;
    let started: BrowserControlResult;
    let refusedError: unknown;
    const forgetRefusedRuntime = () => {
      if (nextRuntime !== previousRuntime) nextRuntime.dispose?.();
      this.runtime = previousRuntime;
      this.runtimeRoute = previousRuntimeRoute;
      this.implicitLaunch = undefined;
      this.routeBlocked = true;
      this.routeBlockedByUnprovenLiveness = true;
      this.forceDirectOnReset = true;
    };
    const disposePreviousRuntime = () => {
      if (nextRuntime !== previousRuntime) previousRuntime.dispose?.();
    };
    const guardedStart = assertBeforeStart
      ? () => {
          try {
            assertBeforeStart();
          } catch (err) {
            refusedError = err;
            throw err;
          }
        }
      : undefined;
    try {
      started = await nextRuntime.call(
        { action: 'start' },
        guardedStart ? { assertBeforeStart: guardedStart } : undefined,
      );
    } catch (err) {
      if (refusedError !== undefined) {
        forgetRefusedRuntime();
        throw refusedError;
      }
      disposePreviousRuntime();
      await this.stopAndForget(nextRuntime, process.platform !== 'win32');
      return {
        ok: false,
        action: 'start',
        errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        message: redactBrowserProxyText(err),
      };
    }
    if (refusedError !== undefined) {
      forgetRefusedRuntime();
      throw refusedError;
    }
    if (!started.ok) {
      disposePreviousRuntime();
      if (await this.revokeRouteOnOwnershipError(started)) return actionWithProxy(started, undefined);
      await this.stopAndForget(nextRuntime, process.platform !== 'win32');
      return {
        ...started,
        action: 'start',
        message: redactBrowserProxyText(started.message ?? 'browser start failed'),
      };
    }
    this.routeBlocked = false;

    if (requested.mode === 'proxied') {
      const handoff = createWindowsChromeProxyGuard(this.resolveManagedProfileName());
      let ownershipFailure: ManagedChromeOwnershipError | undefined;
      const onFailure = (error?: ManagedChromeOwnershipError) => {
        if (error) {
          ownershipFailure = error;
          void this.revokeWindowsHandoff();
        } else {
          this.routeBlocked = true;
          this.routeBlockedByUnprovenLiveness = false;
        }
      };
      const coordinator = this.options.createProxyAuth?.(requested, this.logger, onFailure)
        ?? new BrowserProxyAuthCoordinator(
          requested,
          this.logger,
          onFailure,
          undefined,
          this.resolveManagedUserDataDir(),
          handoff,
        );
      try {
        await coordinator.start(this.resolveCdpHttpUrl());
        if (ownershipFailure) throw ownershipFailure;
        if (this.routeBlocked) {
          throw new Error('proxy authentication failed while the managed browser was starting');
        }
      } catch (err) {
        await coordinator.dispose();
        disposePreviousRuntime();
        const conflict = ownershipFailure ?? (err instanceof ManagedChromeOwnershipError ? err : undefined);
        if (conflict) {
          await this.revokeWindowsHandoff();
          return actionWithProxy({
            ok: false,
            action: 'start',
            status: 409,
            errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
            message: redactBrowserProxyText(conflict),
          }, undefined);
        }
        await this.stopAndForget(nextRuntime, !handoff);
        return {
          ok: false,
          action: 'start',
          errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
          message: redactBrowserProxyText(err),
        };
      }
      this.auth = coordinator;
    }

    disposePreviousRuntime();
    this.route = requested;
    return actionWithProxy(started, requested);
  }

  private async revokeRouteOnOwnershipError(result: BrowserControlResult): Promise<boolean> {
    if (result.ok || result.status !== 409 || result.errorCode !== 'BROWSER_RUNTIME_UNAVAILABLE') return false;
    await this.revokeWindowsHandoff();
    return true;
  }

  private async revokeWindowsHandoff(): Promise<void> {
    if (this.windowsHandoffRevoked) return;
    this.windowsHandoffRevoked = true;
    this.route = undefined;
    this.routeBlocked = true;
    this.routeBlockedByUnprovenLiveness = false;
    this.implicitLaunch = undefined;
    this.forceDirectOnReset = true;
    await this.disposeAuth().catch((err) => {
      this.logger.warn('failed to release the revoked browser proxy connection', redactBrowserProxyText(err));
    });
  }

  private async stopBrowser(request: BackendRequest): Promise<BackendResult> {
    const managedProfile = this.resolveManagedProfileName();
    const requestedProfile = request.profile?.trim() || undefined;
    const targetsThisBrowser = requestedProfile === undefined || requestedProfile === managedProfile;
    const handoff = targetsThisBrowser ? createWindowsChromeProxyGuard(managedProfile) : undefined;
    const result = await this.runtime.call(this.withoutProxy(request));
    if (handoff || this.windowsHandoffRevoked) {
      if (targetsThisBrowser && result.ok && (result.data as { stopped?: boolean } | undefined)?.stopped === true) {
        await this.disposeAuth();
        this.resetStoppedRuntime();
        return actionWithProxy(result, undefined);
      }
      await this.revokeWindowsHandoff();
      return actionWithProxy(result.ok ? {
        ok: false,
        action: 'stop',
        status: 409,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: 'Windows Chrome handoff stop could not be verified',
      } : result, undefined);
    }

    if (!result.ok) {
      if (targetsThisBrowser && !mentionsUntornDownBrowser(result.message)
        && await this.terminateManagedPortOwner()) {
        await this.disposeAuth();
        this.resetStoppedRuntime();
        return actionWithProxy({
          ok: true,
          action: 'stop',
          status: 200,
          data: { stopped: true },
        }, undefined);
      }
      this.routeBlocked = true;
      return actionWithProxy(result, this.route);
    }

    let stoppedSafely = (await this.resolveLiveness()) === 'gone';
    if (!stoppedSafely) {
      stoppedSafely = await this.closeAdoptedBrowserIfManaged();
    }
    if (!stoppedSafely) {
      stoppedSafely = await this.terminateManagedPortOwner();
    }
    if (stoppedSafely) {
      await this.disposeAuth();
      this.resetStoppedRuntime();
      return actionWithProxy({
        ...result,
        data: { ...(result.data as Record<string, unknown> | undefined), stopped: true },
      }, undefined);
    }
    this.routeBlocked = true;
    return actionWithProxy({
      ok: false,
      action: 'stop',
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: 'managed browser stop could not be verified',
    }, this.route);
  }

  private async resolveLiveness(known?: BrowserControlResult): Promise<Liveness> {
    if (this.windowsHandoffRevoked) return 'unproven';
    const cheap = known ? runningState(known) : 'unknown';
    if (cheap === 'running') return 'running';
    if (cheap === 'unknown') {
      const status = await this.runtime.call({ action: 'status' });
      if (await this.revokeRouteOnOwnershipError(status)) return 'unproven';
      if (runningState(status) === 'running') return 'running';
    }
    return (await this.confirmBrowserGone()) ? 'gone' : 'unproven';
  }

  private async confirmBrowserGone(): Promise<boolean> {
    try {
      return await (this.options.isBrowserGone ?? isManagedBrowserGone)(
        this.resolveCdpHttpUrl(),
      );
    } catch (err) {
      this.logger.warn('managed browser liveness probe failed', redactBrowserProxyText(err));
      return false;
    }
  }

  private async closeAdoptedBrowserIfManaged(): Promise<boolean> {
    const expectedUserDataDir = this.resolveManagedUserDataDir();
    if (!expectedUserDataDir) return false;
    try {
      return await (this.options.closeAdoptedBrowser ?? closeAdoptedManagedBrowser)(
        this.resolveCdpHttpUrl(),
        expectedUserDataDir,
      );
    } catch (err) {
      this.logger.warn('managed browser adopted close failed', redactBrowserProxyText(err));
      return false;
    }
  }

  private async terminateManagedPortOwner(): Promise<boolean> {
    const expectedUserDataDir = this.resolveManagedUserDataDir();
    if (!expectedUserDataDir) return false;
    const cdpHttpUrl = this.resolveCdpHttpUrl();
    let cdpPort: number;
    try {
      cdpPort = Number(new URL(cdpHttpUrl).port || 80);
    } catch {
      return false;
    }
    const terminate = this.options.terminateManagedPortOwner;
    if (!terminate) return false;
    try {
      return await terminate({ cdpHttpUrl, cdpPort, userDataDir: expectedUserDataDir });
    } catch (err) {
      this.logger.warn('managed browser termination failed', redactBrowserProxyText(err));
      return false;
    }
  }

  private async stopCurrentRuntime(): Promise<BackendResult> {
    const handoff = createWindowsChromeProxyGuard(this.resolveManagedProfileName());
    const stopped = await this.runtime.call({ action: 'stop' });
    if (handoff && (!stopped.ok || (stopped.data as { stopped?: boolean } | undefined)?.stopped !== true)) {
      await this.revokeWindowsHandoff();
      return {
        ok: false,
        action: 'start',
        status: 409,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: 'Windows Chrome handoff stop could not be verified',
      };
    }
    if (!stopped.ok) {
      if (!mentionsUntornDownBrowser(stopped.message) && await this.terminateManagedPortOwner()) {
        await this.disposeAuth();
        return {
          ok: true,
          action: 'stop',
          status: 200,
          data: { stopped: true },
        };
      }
      this.routeBlocked = true;
      this.logger.warn('managed browser route transition stop failed', {
        errorCode: stopped.errorCode,
        message: redactBrowserProxyText(stopped.message ?? ''),
      });
      return {
        ok: false,
        action: 'start',
        errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        message: 'cannot change browser proxy route because the current browser could not be stopped',
      };
    }
    if (!handoff && (await this.resolveLiveness()) !== 'gone') {
      this.routeBlocked = true;
      return {
        ok: false,
        action: 'start',
        errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        message: 'cannot change browser proxy route because a pre-existing browser process could not be stopped',
      };
    }
    await this.disposeAuth();
    return stopped;
  }

  private async stopAndForget(runtime: BackendRuntimeShape, reclaimPort = true): Promise<void> {
    let stoppedSafely = true;
    const handoff = createWindowsChromeProxyGuard(this.resolveManagedProfileName());
    reclaimPort &&= !handoff && !this.windowsHandoffRevoked;
    try {
      const stopped = await runtime.call({ action: 'stop' });
      if (!stopped.ok) {
        stoppedSafely = false;
        reclaimPort &&= !mentionsUntornDownBrowser(stopped.message);
      } else if (handoff || this.windowsHandoffRevoked) {
        stoppedSafely = (stopped.data as { stopped?: boolean } | undefined)?.stopped === true;
      } else {
        stoppedSafely = (await this.resolveLiveness()) === 'gone';
      }
    } catch (err) {
      stoppedSafely = false;
      this.logger.warn('managed browser cleanup after failed start threw', redactBrowserProxyText(err));
    }
    if (!stoppedSafely && reclaimPort && !this.windowsHandoffRevoked) {
      stoppedSafely = await this.terminateManagedPortOwner();
    }
    runtime.dispose?.();
    if (this.runtime === runtime) {
      if (stoppedSafely) {
        this.resetStoppedRuntime(true);
      } else {
        if (handoff) await this.revokeWindowsHandoff();
        this.route = undefined;
        this.used = true;
        this.routeBlocked = true;
        this.forceDirectOnReset = true;
      }
    }
  }

  private resetStoppedRuntime(forceDirect = false): void {
    this.linkHandoff?.dispose();
    this.runtime.dispose?.();
    const replaceWithDirect =
      forceDirect || this.forceDirectOnReset || this.route?.mode === 'proxied';
    this.route = undefined;
    this.used = false;
    this.windowsHandoffRevoked = false;
    this.routeBlockedByUnprovenLiveness = false;
    this.implicitLaunch = 'next';
    if (!replaceWithDirect) {
      this.routeBlocked = false;
      return;
    }
    const createRuntime = this.options.createRuntime;
    if (!createRuntime) {
      this.routeBlocked = true;
      return;
    }
    try {
      this.runtime = createRuntime({ mode: 'direct' });
      this.runtimeRoute = { mode: 'direct' };
      this.routeBlocked = false;
      this.forceDirectOnReset = false;
    } catch (err) {
      this.routeBlocked = true;
      this.logger.warn('managed browser direct runtime reset failed', redactBrowserProxyText(err));
    }
  }

  private async disposeAuth(): Promise<void> {
    const auth = this.auth;
    this.auth = undefined;
    await auth?.dispose();
  }

  private withoutProxy(request: BackendRequest): BrowserControlRequest {
    const {
      proxyServer: _proxyServer,
      proxyAllowedHostnames: _proxyAllowedHostnames,
      ...rest
    } = request;
    return rest;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation);
    this.transition = result.then(() => undefined, () => undefined);
    return result;
  }
}
