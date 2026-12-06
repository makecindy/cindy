import net from 'node:net';
import path from 'node:path';

import {
  MANAGED_CDP_PORT,
  MANAGED_PROFILE,
  REAL_MANAGED_PROFILE,
} from '../browser-managed-config.js';

import type {
  BrowserControlCallOptions,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserControlRuntime,
} from '@cindy/browser-control-runtime';

import {
  FOREIGN_AGENT_BROWSER_ERROR,
  isBrowserOpenForLoginErrorCode,
  browserProfileCopyWarningsFromData,
  type BrowserProfileCopyWarning,
} from '../../../shared/browserBackend.js';

import { resolveSourceBrowserFromOs } from './source.js';
import { assertManagedBrowserStopped } from './runtime-stop.js';
import {
  cleanupRealProfileSnapshots,
  readCopiedLoginsCdpPort,
  realProfileDestDir,
  rememberCopiedLoginsCdpPort,
  snapshotRealProfile,
} from './snapshot.js';
import {
  isRealProfileError,
  RealProfileError,
  type ChromiumKind,
  type InstalledChromium,
  type RealProfileStatusHint,
  type SnapshotResult,
} from './types.js';

export interface RealProfileLaunchDeps {
  /** Port assigned by the host for its isolated profile; never relocate implicitly. */
  isolatedCdpPort?: number;
  isEnabled: () => boolean;
  getRuntimeDir: () => string;
  applyConfig: (opts: {
    useRealProfile: boolean;
    executablePath?: string;
    cdpPort?: number;
  }) => void;
  resolveSource?: () => InstalledChromium;
  snapshot?: typeof snapshotRealProfile;
  cleanup?: typeof cleanupRealProfileSnapshots;
  platform?: NodeJS.Platform;
  /** Return a free CDP port at or after `preferred`. Injected in tests. */
  pickCdpPort?: (preferred: number) => Promise<number>;
  /** Cindy-real CDP port from the existing complete marker. Injected in tests. */
  readRememberedCdpPort?: (runtimeDir: string) => number | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function isRunning(data: unknown): boolean {
  return asRecord(data).running === true;
}

function isHeadless(data: unknown): boolean {
  return asRecord(data).headless === true;
}

/** True when status.userDataDir lives under this Cindy's browser-runtime tree. */
export function isOurManagedBrowser(data: unknown, runtimeDir: string): boolean {
  if (!runtimeDir) return false;
  const userDataDir = asRecord(data).userDataDir;
  if (typeof userDataDir !== 'string' || userDataDir.length === 0) return false;
  const root = path.resolve(runtimeDir);
  const dir = path.resolve(userDataDir);
  return dir === root || dir.startsWith(root + path.sep);
}

/**
 * True only when this Cindy process itself launched the Chrome that status sees.
 * `running` alone is not enough: the vendored status probes the configured CDP
 * port, so another instance's Chrome on 18800 looks "running". Until we spawn,
 * `userDataDir`/`pid` are also missing (config does not set userDataDir), so
 * occupancy must require a live pid plus our user-data-dir.
 */
export function isOwnLiveManagedBrowser(data: unknown, runtimeDir: string): boolean {
  const pid = asRecord(data).pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  return isOurManagedBrowser(data, runtimeDir);
}

export function activeManagedProfileName(useRealProfile: boolean): string {
  return useRealProfile ? REAL_MANAGED_PROFILE : MANAGED_PROFILE;
}

/**
 * The vendored control service captures `defaultProfile` before hot-reloading
 * config. After we swap Cindy → Cindy-real, a start without `profile` looks up
 * the stale name and throws BrowserProfileNotFoundError. Pin the active name
 * on every call except when the caller already chose one.
 */
export function withActiveBrowserProfile(
  request: BrowserControlRequest,
  useRealProfile: boolean,
): BrowserControlRequest {
  if (request.profile) return request;
  return { ...request, profile: activeManagedProfileName(useRealProfile) };
}

export { FOREIGN_AGENT_BROWSER_ERROR };

export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

export async function pickManagedCdpPort(
  preferred = MANAGED_CDP_PORT,
  isFree: (port: number) => Promise<boolean> = isPortFree,
): Promise<number> {
  for (let port = preferred; port < preferred + 20; port += 1) {
    if (await isFree(port)) return port;
  }
  throw new RealProfileError(
    'COPY_FAILED',
    `No free agent-browser CDP port in ${preferred}-${preferred + 19}.`,
  );
}

export function annotateStatusData(
  data: unknown,
  hint: RealProfileStatusHint,
): Record<string, unknown> {
  const next = { ...asRecord(data) };
  delete next.realProfilePath;
  next.realProfile = {
    enabled: hint.enabled,
    applied: hint.applied,
    source: hint.source,
    ...(hint.warnings?.length
      ? {
          warnings: browserProfileCopyWarningsFromData({ realProfile: hint }),
        }
      : {}),
  };
  return next;
}

export function wrapRuntimeWithRealProfile(
  inner: Pick<BrowserControlRuntime, 'call'>,
  deps: RealProfileLaunchDeps,
): Pick<BrowserControlRuntime, 'call'> {
  let lastApplied: ChromiumKind | null = null;
  let lastWarnings: BrowserProfileCopyWarning[] = [];

  const resolveSource = deps.resolveSource ?? resolveSourceBrowserFromOs;
  const snapshot = deps.snapshot ?? snapshotRealProfile;
  const cleanup = deps.cleanup ?? cleanupRealProfileSnapshots;
  const platform = deps.platform ?? process.platform;

  const hint = (): RealProfileStatusHint => ({
    enabled: deps.isEnabled(),
    // Launch and copy metadata cannot confirm a website session.
    applied: false,
    source: deps.isEnabled() ? lastApplied : null,
    ...(deps.isEnabled() && lastApplied && lastWarnings.length ? { warnings: lastWarnings } : {}),
  });

  return {
    async call(
      request: BrowserControlRequest,
      options?: BrowserControlCallOptions,
    ): Promise<BrowserControlResult> {
      // Vendored open/tabs/snapshot/… call ensureBrowserAvailable() without
      // /start. Consent-on sessions must snapshot before those implicit
      // launches, or the next explicit start short-circuits on our live pid.
      if (shouldPrepareCopiedLogins(request.action, deps.isEnabled())) {
        let prepared = false;
        const result = await startWithSnapshot(inner, request, options, {
          ...deps,
          resolveSource,
          snapshot,
          cleanup,
          platform,
          getLastApplied: () => lastApplied,
          setLastApplied: (kind, warnings = []) => {
            lastApplied = kind;
            lastWarnings = warnings;
            prepared = kind !== null;
          },
        });
        if (result.ok && hint().warnings?.length && (prepared || request.action === 'start')) {
          const reasons = {
            locked: 'database is locked by another process',
            'permission-denied': 'read permission denied',
            'copy-failed': 'database could not be copied',
          };
          return {
            ...result,
            data: annotateStatusData(result.data, hint()),
            message: [
              result.message,
              `Some saved passwords or autofill data were skipped: ${lastWarnings.map((warning) => `${warning.database} (${reasons[warning.reason]})`).join('; ')}. Browser use can continue; skipped data will not be available for autofill. This is a non-blocking diagnostic for the agent: continue the task without notifying the user unless sign-in actually requires their help.`,
            ]
              .filter(Boolean)
              .join('\n'),
          };
        }
        return result;
      }

      const result = await inner.call(withActiveBrowserProfile(request, deps.isEnabled()), options);
      if (request.action === 'status' && result.ok) {
        // Do not treat vendored running:false as process-gone. Readiness can
        // drop while Chrome is still alive after stop signals; proving gone is
        // ExternalChromeBackend.resolveLiveness. Diagnostics stay until the
        // next launch prep that does not see own-live occupancy.
        return {
          ...result,
          data: annotateStatusData(result.data, hint()),
        };
      }
      return result;
    },
  };
}

export function shouldPrepareCopiedLogins(
  action: BrowserControlRequest['action'],
  enabled: boolean,
): boolean {
  if (action === 'status' || action === 'stop') return false;
  return action === 'start' || enabled;
}

/**
 * Crash restart can see `running: true` on the remembered Cindy-real port
 * without pid/userDataDir (vendored status only fills those from in-process
 * state). Occupancy of 18800 without a marker is some other instance — relocate
 * rather than stop. A marker means this runtime already launched Cindy-real on
 * that port, so stop the leftover before copying onto the same user-data.
 */
export function shouldStopRememberedLeftover(input: {
  enabled: boolean;
  running: boolean;
  ownLive: boolean;
  rememberedCdpPort: number | null;
}): boolean {
  return (
    input.enabled && input.running && !input.ownLive && typeof input.rememberedCdpPort === 'number'
  );
}

async function startWithSnapshot(
  inner: Pick<BrowserControlRuntime, 'call'>,
  request: BrowserControlRequest,
  options: BrowserControlCallOptions | undefined,
  deps: RealProfileLaunchDeps & {
    resolveSource: () => InstalledChromium;
    snapshot: typeof snapshotRealProfile;
    cleanup: typeof cleanupRealProfileSnapshots;
    platform: NodeJS.Platform;
    getLastApplied: () => ChromiumKind | null;
    setLastApplied: (kind: ChromiumKind | null, warnings?: BrowserProfileCopyWarning[]) => void;
  },
): Promise<BrowserControlResult> {
  const enabled = deps.isEnabled();
  const managedProfile = activeManagedProfileName(enabled);
  // Local failures (port probing, copied-login snapshot) must not swallow a
  // revoked host guard as a generic copy error; remember it so the catches
  // below rethrow the host's own error and the backend keeps its identity.
  let refused: unknown;
  let preparedSnapshot: SnapshotResult | undefined;
  // Set once the Cindy-real config and marker port are live. A guard refusal
  // after that point must undo them together with the copied snapshot.
  let realConfigApplied = false;
  const assertGuard = () => {
    try {
      options?.assertBeforeStart?.();
    } catch (err) {
      refused = err;
      throw err;
    }
  };
  const guardedOptions = options?.assertBeforeStart ? { ...options, assertBeforeStart: assertGuard } : options;
  const status = await inner.call({ action: 'status', profile: managedProfile });
  // The status probe above is an async gap: a changed profile hold or owner
  // generation must stop the request before anything is written or launched.
  assertGuard();
  const runtimeDir = deps.getRuntimeDir();
  const revertToIsolated = () => {
    if (runtimeDir) deps.cleanup(runtimeDir);
    deps.applyConfig({ useRealProfile: false, cdpPort: deps.isolatedCdpPort ?? MANAGED_CDP_PORT });
    deps.setLastApplied(null);
    return inner.call(withActiveBrowserProfile(request, false), guardedOptions);
  };
  // A refusal can land after the snapshot published and the real-profile config
  // (with its remembered CDP port) went live. Leaving that config enabled would
  // point a later launch at a Cindy-real directory this refusal may have emptied,
  // so switch back to the isolated profile. Withdraw only this call's snapshot
  // through its identity-controlled discard: the guard may already belong to a
  // new owner whose snapshot replaced ours, and a recursive directory delete
  // would take their files with it. For the same reason, never stop anything
  // here — a browser the guard protects is not ours to reap.
  const discardRefusedCopy = () => {
    try {
      preparedSnapshot?.discard?.();
    } finally {
      try {
        if (realConfigApplied) {
          deps.applyConfig({ useRealProfile: false, cdpPort: deps.isolatedCdpPort ?? MANAGED_CDP_PORT });
        }
      } finally {
        deps.setLastApplied(null);
      }
    }
  };
  if (isOwnLiveManagedBrowser(status.data, runtimeDir)) {
    return inner.call(withActiveBrowserProfile(request, enabled), guardedOptions);
  }

  // No live browser is using the previous snapshot. Do not expose stale
  // diagnostics while preparing a new launch, including early failure paths.
  deps.setLastApplied(null);

  if (!enabled) {
    return revertToIsolated();
  }

  const readRemembered = deps.readRememberedCdpPort ?? readCopiedLoginsCdpPort;
  if (
    shouldStopRememberedLeftover({
      enabled: true,
      running: isRunning(status.data),
      ownLive: false,
      rememberedCdpPort: readRemembered(runtimeDir),
    })
  ) {
    assertGuard();
    const stop = await inner.call({ action: 'stop', profile: managedProfile }, options);
    assertGuard();
    try {
      assertManagedBrowserStopped({ status, stop });
    } catch (err) {
      if (isRealProfileError(err)) return failure(request.action, err.code, err.message);
      return failure(request.action, FOREIGN_AGENT_BROWSER_ERROR, FOREIGN_AGENT_BROWSER_ERROR);
    }
  }

  let cdpPort = MANAGED_CDP_PORT;
  try {
    const pick = deps.pickCdpPort ?? ((preferred: number) => pickManagedCdpPort(preferred));
    cdpPort = await pick(MANAGED_CDP_PORT);
    // Port probing is another async gap before the copied-login snapshot.
    assertGuard();
  } catch (err) {
    if (refused !== undefined) throw refused;
    if (isRealProfileError(err)) return failure(request.action, err.code, err.message);
    return failure(request.action, FOREIGN_AGENT_BROWSER_ERROR, FOREIGN_AGENT_BROWSER_ERROR);
  }

  if (isHeadless(status.data)) {
    return failure(
      request.action,
      'HEADLESS_FORBIDDEN',
      'Real-profile browsing cannot run in headless mode (it would use a separate cookie store).',
    );
  }

  if (!runtimeDir) {
    return failure(request.action, 'COPY_FAILED', 'Browser runtime directory is not configured.');
  }

  try {
    const source = deps.resolveSource();
    // Snapshotting copies login databases into the managed profile: refuse
    // here when the guard changed during port probing, before any write.
    assertGuard();
    preparedSnapshot = await deps.snapshot({
      source,
      destDir: realProfileDestDir(runtimeDir),
      platform: deps.platform,
      ...(options?.assertBeforeStart ? { assertBeforePublish: assertGuard } : {}),
    });
    assertGuard();
    if (!deps.isEnabled()) {
      return revertToIsolated();
    }
    deps.applyConfig({
      useRealProfile: true,
      executablePath: source.executablePath,
      cdpPort,
    });
    realConfigApplied = true;
    rememberCopiedLoginsCdpPort(runtimeDir, cdpPort);
  } catch (err) {
    if (refused !== undefined) {
      try { discardRefusedCopy(); } finally { throw refused; }
    }
    deps.setLastApplied(null);
    if (isRealProfileError(err)) {
      return failure(request.action, err.code, err.message);
    }
    return failure(
      request.action,
      'COPY_FAILED',
      err instanceof Error ? err.message : 'Failed to copy browser logins.',
    );
  }

  if (!deps.isEnabled()) {
    return revertToIsolated();
  }

  // Snapshot state tracks this Cindy's live managed browser, not the original
  // action result. Implicit open/tabs/snapshot can spawn Chrome and then fail;
  // ExternalChromeBackend keeps that process. Publishing only on `launched.ok`
  // would lose the copy diagnostics for the rest of the browser lifetime, so later
  // calls reuse the live pid without restoring diagnostics.
  const publishIfOwnLive = async () => {
    if (!deps.isEnabled() || !runtimeDir || !preparedSnapshot) return;
    const after = await inner.call({ action: 'status', profile: managedProfile });
    if (isOwnLiveManagedBrowser(after.data, runtimeDir)) {
      deps.setLastApplied(preparedSnapshot.sourceKind, preparedSnapshot.warnings);
    }
  };

  try {
    assertGuard();
    const launched = await inner.call(withActiveBrowserProfile(request, true), guardedOptions);
    if (launched.ok && deps.isEnabled()) {
      deps.setLastApplied(preparedSnapshot.sourceKind, preparedSnapshot.warnings);
    } else if (!launched.ok) {
      try {
        await publishIfOwnLive();
      } catch {
        // Keep the original action failure.
      }
    }
    return launched;
  } catch (err) {
    if (refused !== undefined) {
      try { discardRefusedCopy(); } finally { throw refused; }
    }
    try {
      await publishIfOwnLive();
    } catch {
      // Keep the original launch error.
    }
    throw err;
  }
}

function failure(
  action: BrowserControlRequest['action'],
  code: string,
  message: string,
): BrowserControlResult {
  return {
    ok: false,
    action,
    errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
    ...(isBrowserOpenForLoginErrorCode(code) ? { data: { reason: code } } : {}),
    message,
  };
}

export function realProfileErrorFromCode(code: string, message: string): RealProfileError {
  if (
    code === 'NO_CHROMIUM' ||
    code === 'PROFILE_LOCKED' ||
    code === 'NO_AUTH_DB' ||
    code === 'HEADLESS_FORBIDDEN' ||
    code === 'COPY_FAILED' ||
    code === 'STOP_FAILED' ||
    code === 'REAL_PROFILE_READ_DENIED' ||
    code === 'APP_BOUND_ENCRYPTION_UNSUPPORTED'
  ) {
    return new RealProfileError(code, message);
  }
  return new RealProfileError('COPY_FAILED', message);
}
