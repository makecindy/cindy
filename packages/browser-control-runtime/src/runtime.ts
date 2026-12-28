import type { BrowserDispatchRequest } from './_generated/extension/src/browser/routes/dispatcher.js';
import { assertManagedChromeProfileOwnership, captureRecipeOwnership } from './shim/windows-chrome-handoff.js';
import {
  ManagedChromeOwnershipError,
  ManagedChromeVerificationError,
} from './shim/managed-chrome-ownership.js';
import { getRuntimeConfig, setBrowserRuntimeConfig } from './shim/runtime-config-snapshot.js';
import { setBrowserRuntimeLogSink, type LogSink } from './shim/logging-core.js';
import { sanitizeNaming, sanitizeNamingString } from './shim/sanitize-naming.js';
import type { OpenClawConfig } from './shim/config-contracts.js';
import type { WindowsChromeProcessControl } from './shim/chrome-startup.js';
import type {
  BrowserControlAction,
  BrowserControlCallOptions,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserControlRuntime,
} from './types.js';
import { parseBrowserProxyServer, redactBrowserProxyText } from './proxy.js';
import { RecipeBrowserSessions } from './recipe-sessions.js';
import { buildScrollFnSource, resolveScrollDelta } from './scroll.js';
import { openRecipeSocket } from './recipe-socket.js';
import {
  consumeManagedLaunchRefusal,
  ManagedLaunchRefusedError,
  runWithManagedLaunchGuard,
} from './shim/managed-launch-guard.js';
import { resolveTargetIdFromTabs } from './_generated/extension/src/browser/target-id.js';

const loadDispatch = () => import('./_generated/extension/src/browser/local-dispatch.runtime.js');
let dispatchModule: ReturnType<typeof loadDispatch> | undefined;
async function dispatchBrowserControlRequest(request: BrowserDispatchRequest) {
  const dispatch = await (dispatchModule ??= loadDispatch().catch(error => {
    dispatchModule = undefined;
    throw error;
  }));
  return dispatch.dispatchBrowserControlRequest(request);
}

type Method = 'GET' | 'POST' | 'DELETE';
interface DispatchPlan {
  method: Method;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

const DIAGNOSTIC_ACTIONS: ReadonlySet<BrowserControlAction> = new Set([
  'status',
  'profiles',
  'doctor',
]);

export function planDispatch(req: BrowserControlRequest): DispatchPlan {
  if (
    (req.proxyServer !== undefined || req.proxyAllowedHostnames !== undefined)
    && req.action !== 'start'
  ) {
    throw new Error('proxyServer and proxyAllowedHostnames are only valid for action=start');
  }
  if (
    req.action === 'start'
    && (req.proxyServer !== undefined || req.proxyAllowedHostnames !== undefined)
  ) {
    parseBrowserProxyServer(req.proxyServer, req.proxyAllowedHostnames);
  }
  const profileQuery = req.profile ? { profile: req.profile } : undefined;
  const withProfile = (q?: Record<string, unknown>): Record<string, unknown> | undefined => {
    const merged = { ...profileQuery, ...q };
    return Object.keys(merged).length > 0 ? merged : undefined;
  };
  const a: BrowserControlAction = req.action;
  switch (a) {
    case 'recipeCommand':
      throw new Error('recipeCommand uses the internal adapter transport');
    case 'doctor':
      return { method: 'GET', path: '/doctor', query: withProfile() };
    case 'status':
      return { method: 'GET', path: '/', query: withProfile() };
    case 'profiles':
      return { method: 'GET', path: '/profiles', query: withProfile() };
    case 'start':
      return { method: 'POST', path: '/start', query: withProfile(), body: {} };
    case 'stop':
      return { method: 'POST', path: '/stop', query: withProfile(), body: {} };
    case 'tabs':
      return { method: 'GET', path: '/tabs', query: withProfile() };
    case 'open':
      return {
        method: 'POST',
        path: '/tabs/open',
        query: withProfile(),
        body: {
          url: req.url ?? req.targetUrl,
          label: req.label,
          background: req.background ?? true,
        },
      };
    case 'focus':
      return {
        method: 'POST',
        path: '/tabs/focus',
        query: withProfile(),
        body: { targetId: req.targetId, label: req.label },
      };
    case 'close':
      return {
        method: 'DELETE',
        path: `/tabs/${encodeURIComponent(req.targetId ?? '')}`,
        query: withProfile(),
      };
    case 'navigate':
      return {
        method: 'POST',
        path: '/navigate',
        query: withProfile(),
        body: { url: req.url, targetId: req.targetId },
      };
    case 'snapshot':
      return {
        method: 'GET',
        path: '/snapshot',
        query: withProfile({
          targetId: req.targetId,
          format: req.snapshotFormat,
          refs: req.refs,
          interactive: req.interactive,
          compact: req.compact,
          depth: req.depth,
          mode: req.mode,
          selector: req.selector,
          frame: req.frame,
          labels: req.labels,
          urls: req.urls,
          limit: req.limit,
          maxChars: req.maxChars,
          timeoutMs: req.timeoutMs,
        }),
      };
    case 'screenshot':
      return {
        method: 'POST',
        path: '/screenshot',
        query: withProfile(),
        body: {
          targetId: req.targetId,
          fullPage: req.fullPage,
          ref: req.ref,
          element: req.element,
          type: req.type,
          labels: req.labels,
          timeoutMs: req.timeoutMs,
        },
      };
    case 'console':
      return {
        method: 'GET',
        path: '/console',
        query: withProfile({ targetId: req.targetId, level: req.level }),
      };
    case 'pdf':
      return { method: 'POST', path: '/pdf', query: withProfile(), body: { targetId: req.targetId } };
    case 'upload':
      return {
        method: 'POST',
        path: '/hooks/file-chooser',
        query: withProfile(),
        body: {
          paths: req.paths,
          ref: req.ref,
          inputRef: req.inputRef,
          element: req.element,
          query: req.query,
          targetId: req.targetId,
          timeoutMs: req.timeoutMs,
        },
      };
    case 'dialog':
      return {
        method: 'POST',
        path: '/hooks/dialog',
        query: withProfile(),
        body: {
          accept: req.accept,
          promptText: req.promptText,
          dialogId: req.dialogId,
          targetId: req.targetId,
          timeoutMs: req.timeoutMs,
        },
      };
    case 'act':
      if (req.request?.kind === 'scroll') {
        const { deltaX, deltaY } = resolveScrollDelta(req.request);
        return {
          method: 'POST',
          path: '/act',
          query: withProfile(),
          body: {
            kind: 'evaluate',
            fn: buildScrollFnSource({ selector: req.request.ref ? undefined : req.request.selector, deltaX, deltaY }),
            ...(req.request.ref ? { ref: req.request.ref } : {}),
            targetId: req.request.targetId ?? req.targetId,
            timeoutMs: req.request.timeoutMs ?? req.timeoutMs,
          },
        };
      }
      return {
        method: 'POST',
        path: '/act',
        query: withProfile(),
        body: {
          ...req.request,
          targetId: req.request?.targetId ?? req.targetId,
          timeoutMs: req.request?.timeoutMs ?? req.timeoutMs,
        },
      };
    case 'requests':
      return {
        method: 'GET',
        path: '/requests',
        query: withProfile({ targetId: req.targetId, filter: req.filter, clear: req.clear }),
      };
    case 'responseBody':
      return {
        method: 'POST',
        path: '/response/body',
        query: withProfile(),
        body: {
          targetId: req.targetId,
          url: req.url,
          timeoutMs: req.timeoutMs,
          maxChars: req.maxChars,
        },
      };
    default: {
      const exhaustive: never = a;
      throw new Error(`unknown browser action: ${String(exhaustive)}`);
    }
  }
}

export interface CreateBrowserControlRuntimeOptions {
  config?: OpenClawConfig;
  logSink?: LogSink;
  windowsChromeProcessControl?: WindowsChromeProcessControl;
}

function parseRecipeScope(scope: string): [string, string] | null {
  try {
    const parsed = JSON.parse(scope);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
  }
  return null;
}

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function extractBodyString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  return normalizeNonEmptyString((body as Record<string, unknown>)[key]);
}

function isBlockedByDialog(body: unknown): boolean {
  return Boolean(
    body
    && typeof body === 'object'
    && !Array.isArray(body)
    && (body as { blockedByDialog?: unknown }).blockedByDialog === true,
  );
}

function isCloseActRequest(act: unknown): boolean {
  if (!act || typeof act !== 'object') return false;
  const record = act as { kind?: unknown; actions?: unknown };
  if (record.kind === 'close') return true;
  if (record.kind === 'batch' && Array.isArray(record.actions)) {
    return record.actions.some((item) => isCloseActRequest(item));
  }
  return false;
}

function recipeProfileMatches(
  sessionProfile: string,
  requestedProfile: string | undefined,
  responseProfile: string | undefined,
  defaultProfile: string | undefined,
): boolean {
  const reqProfile = normalizeNonEmptyString(requestedProfile);
  const resProfile = normalizeNonEmptyString(responseProfile);
  const defProfile = normalizeNonEmptyString(defaultProfile);
  if (reqProfile !== undefined) {
    if (sessionProfile === reqProfile) return true;
    return sessionProfile === '' && defProfile !== undefined && reqProfile === defProfile;
  }
  if (sessionProfile === '') return true;
  if (defProfile !== undefined && sessionProfile === defProfile) return true;
  if (resProfile !== undefined && sessionProfile === resProfile) return true;
  return false;
}

export function createBrowserControlRuntime(
  options: CreateBrowserControlRuntimeOptions = {},
): BrowserControlRuntime {
  if (options.config) setBrowserRuntimeConfig(options.config);
  if (options.logSink) setBrowserRuntimeLogSink(options.logSink);
  const recipeSessions = new RecipeBrowserSessions();
  const chromeProcessControl = options.windowsChromeProcessControl;
  const resolveDefaultProfile = (): string | undefined =>
    normalizeNonEmptyString(options.config?.browser?.defaultProfile)
    ?? normalizeNonEmptyString(getRuntimeConfig()?.browser?.defaultProfile);

  const ownershipFailure = (action: BrowserControlAction, error: ManagedChromeOwnershipError): BrowserControlResult => {
    const defaultProfile = resolveDefaultProfile();
    recipeSessions.endMatching((scope) => {
      const parsed = parseRecipeScope(scope);
      return parsed !== null && recipeProfileMatches(parsed[0], error.profile, undefined, defaultProfile);
    });
    return {
      ok: false,
      action,
      status: 409,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      message: sanitizeNamingString(error.message),
    };
  };

  const verificationTimeoutFailure = (
    action: BrowserControlAction,
    error: ManagedChromeVerificationError,
  ): BrowserControlResult => ({
    ok: false,
    action,
    status: 503,
    errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    message: sanitizeNamingString(error.message),
  });

  return {
    dispose(): void {
      recipeSessions.dispose();
    },
    async call(
      request: BrowserControlRequest,
      options?: BrowserControlCallOptions,
    ): Promise<BrowserControlResult> {
      if (request.action === 'recipeCommand') {
        try {
          const command = request.recipeCommand;
          if (!command || !request.targetId) throw new Error('recipeCommand requires an explicit targetId and command');
          const scope = JSON.stringify([request.profile ?? '', request.targetId]);
          const profile = request.profile?.trim() || undefined;
          if (command.method !== 'Cindy.begin') {
            await assertManagedChromeProfileOwnership(profile);
            const data = await recipeSessions.call(scope, command.sessionId ?? '', command.method, command.params);
            return { ok: true, action: request.action, data };
          }
          const capturedOwnership = captureRecipeOwnership(profile);
          const listed = await dispatchBrowserControlRequest({ method: 'GET', path: '/tabs', query: profile ? { profile } : undefined });
          if (listed.status >= 400) throw new Error('Cannot resolve browser recipe target');
          const tabs = (listed.body as { tabs?: Array<{ targetId: string; wsUrl?: string }> }).tabs ?? [];
          const resolved = resolveTargetIdFromTabs(request.targetId, tabs);
          if (!resolved.ok) throw new Error(`Selected browser recipe target is ${resolved.reason}`);
          const tab = tabs.find(item => item.targetId === resolved.targetId);
          if (!tab?.wsUrl) throw new Error('Selected browser recipe target is unavailable');
          const guard = capturedOwnership();
          const transport = guard ? await openRecipeSocket(tab.wsUrl, guard) : await openRecipeSocket(tab.wsUrl);
          const data = {
            targetId: tab.targetId,
            sessionId: recipeSessions.begin(JSON.stringify([request.profile ?? '', tab.targetId]), transport),
          };
          return { ok: true, action: request.action, data };
        } catch (error) {
          if (error instanceof ManagedChromeOwnershipError) return ownershipFailure(request.action, error);
          if (error instanceof ManagedChromeVerificationError) return verificationTimeoutFailure(request.action, error);
          return { ok: false, action: request.action, message: error instanceof Error ? error.message : String(error) };
        }
      }
      let plan: DispatchPlan;
      try {
        plan = planDispatch(request);
      } catch (err) {
        return {
          ok: false,
          action: request.action,
          errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      try {
        let refused: unknown;
        const res = await runWithManagedLaunchGuard(options?.assertBeforeStart, async () => {
          const response = await dispatchBrowserControlRequest({
            method: plan.method,
            path: plan.path,
            query: plan.query,
            body: plan.body,
          });
          refused = consumeManagedLaunchRefusal();
          return response;
        }, chromeProcessControl);
        if (refused !== undefined) throw new ManagedLaunchRefusedError(refused);
        const ok = res.status < 400;
        if (ok && request.action === 'stop' && recipeSessions.size > 0) {
          const responseProfile = extractBodyString(res.body, 'profile');
          const defaultProfile = resolveDefaultProfile();
          recipeSessions.endMatching((scope) => {
            const parsed = parseRecipeScope(scope);
            return (
              parsed !== null
              && recipeProfileMatches(parsed[0], request.profile, responseProfile, defaultProfile)
            );
          });
        }
        if (
          ok
          && recipeSessions.size > 0
          && (request.action === 'close' || (request.action === 'act' && isCloseActRequest(request.request)))
          && !isBlockedByDialog(res.body)
        ) {
          const responseProfile = extractBodyString(res.body, 'profile');
          const defaultProfile = resolveDefaultProfile();
          const matchingTargetIds = new Set<string>();
          for (const scope of recipeSessions.scopes()) {
            const parsed = parseRecipeScope(scope);
            if (!parsed) continue;
            const [sessionProfile, sessionTargetId] = parsed;
            if (!recipeProfileMatches(sessionProfile, request.profile, responseProfile, defaultProfile)) continue;
            matchingTargetIds.add(sessionTargetId);
          }
          if (matchingTargetIds.size > 0) {
            const targetsToEnd = new Set<string>();
            try {
              const listed = await dispatchBrowserControlRequest({
                method: 'GET',
                path: '/tabs',
                query: request.profile ? { profile: request.profile } : undefined,
              });
              const listedBody = listed.body as { running?: unknown; tabs?: unknown } | undefined;
              if (
                listed.status < 400
                && listedBody
                && listedBody.running !== false
                && Array.isArray(listedBody.tabs)
              ) {
                const liveTargetIds = new Set<string>();
                let validList = true;
                for (const item of listedBody.tabs) {
                  const id =
                    item && typeof item === 'object'
                      ? normalizeNonEmptyString((item as { targetId?: unknown }).targetId)
                      : undefined;
                  if (!id) {
                    validList = false;
                    break;
                  }
                  liveTargetIds.add(id);
                }
                if (validList) {
                  for (const sessionTargetId of matchingTargetIds) {
                    if (!liveTargetIds.has(sessionTargetId)) {
                      targetsToEnd.add(sessionTargetId);
                    }
                  }
                }
              }
            } catch (err) {
              if (err instanceof ManagedChromeOwnershipError || err instanceof ManagedChromeVerificationError) throw err;
            }
            if (targetsToEnd.size > 0) {
              recipeSessions.endMatching((scope) => {
                const parsed = parseRecipeScope(scope);
                if (!parsed) return false;
                const [sessionProfile, sessionTargetId] = parsed;
                return (
                  recipeProfileMatches(sessionProfile, request.profile, responseProfile, defaultProfile)
                  && targetsToEnd.has(sessionTargetId)
                );
              });
            }
          }
        }
        let body = res.body;
        if (ok && request.action === 'act' && request.request?.kind === 'scroll'
          && body && typeof body === 'object' && 'result' in body) {
          const { result, ...routeData } = body;
          if (result && typeof result === 'object' && !Array.isArray(result)) body = { ...result, ...routeData };
        }
        return {
          ok,
          action: request.action,
          status: res.status,
          data:
            ok && !DIAGNOSTIC_ACTIONS.has(request.action) ? body : sanitizeNaming(body),
          ...(ok
            ? {}
            : {
                errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' as const,
                message: sanitizeNamingString(
                  res.body && typeof res.body === 'object' && 'error' in res.body
                    ? String((res.body as { error?: unknown }).error)
                    : `HTTP ${res.status}`,
                ),
              }),
        };
      } catch (err) {
        if (err instanceof ManagedLaunchRefusedError) throw err.cause ?? err;
        if (err instanceof ManagedChromeOwnershipError) return ownershipFailure(request.action, err);
        if (err instanceof ManagedChromeVerificationError) return verificationTimeoutFailure(request.action, err);
        const message = redactBrowserProxyText(err);
        const disabled = /browser control disabled/i.test(message);
        return {
          ok: false,
          action: request.action,
          errorCode: disabled ? 'BROWSER_RUNTIME_UNAVAILABLE' : 'BROWSER_RUNTIME_ACTION_FAILED',
          message: sanitizeNamingString(message),
        };
      }
    },
  };
}
