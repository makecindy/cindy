import { createHash } from 'node:crypto';
import { MCP_AUTH_LOGIN_TIMEOUT_MS, nextMcpAuthOrder } from '@cindy/maker-core';
import type {
  McpAuthConnection,
  McpAuthLogin,
  McpAuthRuntime,
  McpAuthRuntimeContext,
  McpAuthServerState,
} from '@cindy/maker-core';
import type {
  EngineMcpAuthAction,
  EngineMcpAuthLoginStatus,
  EngineMcpAuthNotice,
} from '@cindy/maker-shared/engine-mcp-auth';

const MAX_SESSIONS_PER_NOTICE = 64;
const MAX_SERVICE_NAME = 80;
const REOPEN_SUFFIX = ':reopen';
export const LOGIN_START_TIMEOUT_MS = 30_000;
const LOGIN_COMPLETE_TIMEOUT_MS = MCP_AUTH_LOGIN_TIMEOUT_MS + 30_000;

export type DismissedMcpAuth = Readonly<Record<string, string>>;

export interface EngineMcpAuthPorts {
  captureScope(): { isCurrent(): boolean };
  readDismissed(): DismissedMcpAuth;
  updateDismissed(mutate: (current: DismissedMcpAuth) => DismissedMcpAuth): Promise<void>;
  canOpenBrowser(): boolean;
  openExternal(url: string): Promise<void>;
  sshHostName(remoteHostId: string): string | null;
  publish(): void;
  warn(operation: string): void;
}

interface Mark {
  identity: string;
  serviceKey: string;
  configKey: string | null;
  localOrigin: string | null;
  serverName: string;
  reason: 'expired' | 'required';
  state: 'needs-login' | 'reopen-task';
  dismissed: boolean;
}

interface Runtime {
  context: McpAuthRuntimeContext;
  scope: { isCurrent(): boolean };
  live: boolean;
  order: number;
  marks: Map<string, Mark>;
  revisions: Map<string, number>;
}

interface Attempt {
  controller: AbortController;
  runtime: Runtime;
}

interface ResolvedService {
  identity: string;
  configKey: string | null;
  localOrigin: string | null;
  order: number;
}

const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

function displayName(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, MAX_SERVICE_NAME) || 'MCP';
}

function localServiceOrigin(raw: string | null | undefined): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.origin : null;
}

function isThisComputer(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || /^127\./.test(host)
    || host === '[::]' || host === '[::1]' || /^\[::ffff:(?:7f[0-9a-f]{2}:|0:0\])/.test(host);
}

function browserUrl(raw: string, localOrigin: string | null): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.hash) return null;
  if (localOrigin !== null && url.origin === localOrigin) return url.href;
  return url.protocol === 'https:' && !isThisComputer(url.hostname) ? url.href : null;
}

export function createEngineMcpAuth(ports: EngineMcpAuthPorts) {
  const runtimes = new Map<string, Runtime>();
  const attempts = new Map<string, Attempt>();
  const failedLogins = new Set<string>();
  const addresses = new Map<string, { identity: string; order: number }>();

  const isCurrent = (runtime: Runtime) =>
    runtimes.get(runtime.context.sessionId) === runtime && runtime.scope.isCurrent();

  const hasMark = (identity: string) =>
    [...runtimes.values()].some(runtime => [...runtime.marks.values()].some(mark => mark.identity === identity));

  const settleIdentity = (identity: string) => {
    attempts.get(identity)?.controller.abort();
    attempts.delete(identity);
    failedLogins.delete(identity);
  };

  const forgetDismissal = (identity: string) => {
    if (!(identity in ports.readDismissed())) return;
    void ports.updateDismissed(current =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== identity)))
      .catch(() => ports.warn('clear-dismissal'));
  };

  const removeMark = (runtime: Runtime, serverName: string): Mark | undefined => {
    const mark = runtime.marks.get(serverName);
    if (!mark) return undefined;
    runtime.marks.delete(serverName);
    if (!hasMark(mark.identity)) settleIdentity(mark.identity);
    return mark;
  };

  const identify = (runtime: Runtime, serverName: string, connection: McpAuthConnection | null) => {
    const { engine, remoteHostId, workingDir } = runtime.context;
    return digest(engine, remoteHostId ?? '', connection?.configHome ?? '', serverName,
      connection?.url ?? '', !connection || connection.isolated ? workingDir : '');
  };

  const serviceKeyOf = ({ context }: Runtime, serverName: string) =>
    digest(context.engine, context.remoteHostId ?? '', serverName);

  const resolveService = async (runtime: Runtime, serverName: string): Promise<ResolvedService> => {
    const connection = await runtime.context.resolveConnection(serverName).catch(() => {
      ports.warn('resolve-connection');
      return null;
    });
    return {
      identity: identify(runtime, serverName, connection),
      configKey: connection?.url
        ? digest(serviceKeyOf(runtime, serverName), connection.configHome ?? '', runtime.context.workingDir) : null,
      localOrigin: localServiceOrigin(connection?.url),
      order: connection?.order ?? runtime.order,
    };
  };

  const adoptAddress = ({ identity, configKey, order }: ResolvedService): boolean => {
    if (configKey === null) return true;
    const known = addresses.get(configKey);
    if (known && known.identity !== identity && order < known.order) return false;
    addresses.set(configKey, { identity, order: Math.max(order, known?.order ?? order) });
    return true;
  };

  const dropMarks = (matches: (mark: Mark, runtime: Runtime) => boolean): boolean => {
    let changed = false;
    for (const runtime of runtimes.values()) {
      for (const [name, mark] of [...runtime.marks]) {
        if (matches(mark, runtime)) changed = !!removeMark(runtime, name) || changed;
      }
    }
    return changed;
  };

  const dropReplaced = ({ identity, configKey }: ResolvedService): boolean =>
    configKey !== null && dropMarks(mark => mark.configKey === configKey && mark.identity !== identity);

  const confirmLogin = (identity: string, source: Runtime) => {
    settleIdentity(identity);
    for (const runtime of runtimes.values()) {
      for (const [serverName, mark] of runtime.marks) {
        if (mark.identity !== identity) continue;
        if (!runtime.live || runtime === source || runtime.context.processKey === source.context.processKey) {
          runtime.marks.delete(serverName);
        } else {
          mark.state = 'reopen-task';
        }
      }
    }
    forgetDismissal(identity);
    ports.publish();
  };

  const observeReady = async (runtime: Runtime, serverName: string, revision: number): Promise<void> => {
    const mark = removeMark(runtime, serverName);
    if (mark) {
      forgetDismissal(mark.identity);
      ports.publish();
    }
    const service = await resolveService(runtime, serverName);
    if (!isCurrent(runtime) || runtime.revisions.get(serverName) !== revision) return;
    forgetDismissal(service.identity);
    const replaced = adoptAddress(service) && dropReplaced(service);
    const recovered = dropMarks((other, owner) => !owner.live && other.identity === service.identity);
    if (replaced || recovered) ports.publish();
  };

  const observeLapse = async (
    runtime: Runtime, serverName: string, reason: Mark['reason'], revision: number,
  ): Promise<void> => {
    const existing = runtime.marks.get(serverName);
    if (existing && (existing.state === 'needs-login' || reason === 'required')) return;
    const service = existing ? null : await resolveService(runtime, serverName);
    if (!isCurrent(runtime) || runtime.revisions.get(serverName) !== revision) return;
    if (service && !adoptAddress(service)) return;
    if (service) dropReplaced(service);
    const { identity, configKey, localOrigin } = (service ?? existing)!;
    runtime.marks.set(serverName, {
      identity,
      serviceKey: serviceKeyOf(runtime, serverName),
      configKey,
      localOrigin,
      serverName,
      reason,
      state: 'needs-login',
      dismissed: identity in ports.readDismissed(),
    });
    ports.publish();
  };

  const openRuntime = (context: McpAuthRuntimeContext): McpAuthRuntime => {
    const runtime: Runtime = {
      context, scope: ports.captureScope(), live: true, order: nextMcpAuthOrder(), marks: new Map(), revisions: new Map(),
    };
    const previous = runtimes.get(context.sessionId);
    runtimes.delete(context.sessionId);
    runtimes.set(context.sessionId, runtime);
    if (previous && previous.marks.size > 0) {
      for (const mark of previous.marks.values()) if (!hasMark(mark.identity)) settleIdentity(mark.identity);
      ports.publish();
    }
    return {
      report(serverName: string, state: McpAuthServerState) {
        if (!runtime.live || !isCurrent(runtime)) return;
        const revision = (runtime.revisions.get(serverName) ?? 0) + 1;
        runtime.revisions.set(serverName, revision);
        void (state === 'ready'
          ? observeReady(runtime, serverName, revision)
          : observeLapse(runtime, serverName, state, revision)
        ).catch(() => ports.warn('observe'));
      },
      close() {
        if (!runtime.live) return;
        runtime.live = false;
        if (runtimes.get(context.sessionId) !== runtime) return;
        const changed = runtime.marks.size > 0;
        for (const [serverName, mark] of [...runtime.marks]) {
          if (mark.state === 'reopen-task') removeMark(runtime, serverName);
        }
        if (runtime.marks.size === 0) runtimes.delete(context.sessionId);
        if (changed) ports.publish();
      },
    };
  };

  const candidates = (identity: string, preferredSessionId?: string): Runtime[] =>
    [...runtimes.values()]
      .filter(runtime => runtime.live && runtime.context.startLogin && isCurrent(runtime)
        && [...runtime.marks.values()].some(mark => mark.identity === identity && mark.state === 'needs-login'))
      .sort((left, right) => Number(right.context.sessionId === preferredSessionId)
        - Number(left.context.sessionId === preferredSessionId));

  const cannotSignIn = (identity: string) =>
    [...runtimes.values()].some(runtime => !runtime.context.startLogin && isCurrent(runtime)
      && [...runtime.marks.values()].some(mark => mark.identity === identity));

  const list = (): EngineMcpAuthNotice[] => {
    const notices = new Map<string, EngineMcpAuthNotice>();
    for (const runtime of [...runtimes.values()].reverse()) {
      if (!isCurrent(runtime)) continue;
      const { remoteHostId, engine, sessionId } = runtime.context;
      for (const mark of runtime.marks.values()) {
        if (mark.dismissed) continue;
        const reopen = mark.state === 'reopen-task';
        const id = reopen ? `${mark.identity}${REOPEN_SUFFIX}` : mark.identity;
        const notice = notices.get(id);
        if (notice) {
          if (notice.sessionIds.length < MAX_SESSIONS_PER_NOTICE) notice.sessionIds.push(sessionId);
          continue;
        }
        const waiting = !reopen && attempts.has(mark.identity);
        const action: EngineMcpAuthAction = reopen || waiting ? 'none'
          : remoteHostId || !ports.canOpenBrowser() ? 'other-computer'
            : candidates(mark.identity).length > 0 ? 'login'
              : cannotSignIn(mark.identity) ? 'other-computer' : 'start-task';
        notices.set(id, {
          id,
          service: displayName(mark.serverName),
          engine,
          reason: mark.reason,
          state: reopen ? 'reopen-task' : waiting ? 'waiting' : 'needs-login',
          action,
          computer: remoteHostId ? ports.sshHostName(remoteHostId) : null,
          overSsh: !!remoteHostId,
          loginFailed: !reopen && failedLogins.has(mark.identity),
          sessionIds: [sessionId],
        });
      }
    }
    return [...notices.values()];
  };

  const login = async (
    id: string, preferredSessionId?: string, isAllowed: () => boolean = () => true,
  ): Promise<{ status: EngineMcpAuthLoginStatus }> => {
    if (attempts.has(id)) return { status: 'waiting' };
    if (!ports.canOpenBrowser()) return { status: 'open-failed' };
    const runtime = candidates(id, preferredSessionId)[0];
    const mark = runtime && [...runtime.marks.values()].find(item => item.identity === id);
    if (!runtime || !mark) return { status: hasMark(id) ? 'task-not-running' : 'unavailable' };
    const scope = ports.captureScope();
    const attempt: Attempt = { controller: new AbortController(), runtime };
    const active = () => attempts.get(id) === attempt && scope.isCurrent() && candidates(id).includes(runtime);
    const fail = (status: EngineMcpAuthLoginStatus, operation: string) => {
      if (attempts.get(id) !== attempt) return { status: hasMark(id) ? status : 'unavailable' as const };
      ports.warn(operation);
      attempts.delete(id);
      attempt.controller.abort();
      if (hasMark(id)) failedLogins.add(id);
      ports.publish();
      return { status };
    };
    attempts.set(id, attempt);
    failedLogins.delete(id);
    ports.publish();
    let started: McpAuthLogin;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      started = await Promise.race([
        runtime.context.startLogin!(mark.serverName, attempt.controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('MCP login did not start in time')), LOGIN_START_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return fail('unavailable', 'login-start');
    } finally {
      clearTimeout(timer);
    }
    const url = browserUrl(started.authorizationUrl, mark.localOrigin);
    if (!url || !active() || !isAllowed()) return fail('unavailable', 'login-start');
    const expiry = setTimeout(() => { fail('unavailable', 'login-complete'); }, LOGIN_COMPLETE_TIMEOUT_MS);
    expiry.unref?.();
    attempt.controller.signal.addEventListener('abort', () => clearTimeout(expiry), { once: true });
    try {
      await ports.openExternal(url);
    } catch {
      return fail('open-failed', 'open-browser');
    }
    void started.completed.then(success => {
      if (attempts.get(id) !== attempt) return;
      if (success && scope.isCurrent()) confirmLogin(id, runtime);
      else fail('unavailable', 'login-complete');
    }, () => { fail('unavailable', 'login-complete'); });
    return { status: 'opened' };
  };

  const dismiss = async (id: string): Promise<{ dismissed: boolean }> => {
    const reopen = id.endsWith(REOPEN_SUFFIX);
    const identity = reopen ? id.slice(0, -REOPEN_SUFFIX.length) : id;
    let serviceKey: string | null = null;
    for (const runtime of runtimes.values()) {
      if (!isCurrent(runtime)) continue;
      for (const mark of runtime.marks.values()) {
        if (mark.identity !== identity || (mark.state === 'reopen-task') !== reopen) continue;
        mark.dismissed = true;
        serviceKey = mark.serviceKey;
      }
    }
    if (!serviceKey) return { dismissed: false };
    ports.publish();
    if (!reopen) {
      const key = serviceKey;
      await ports.updateDismissed(current => ({ ...current, [identity]: key }))
        .catch(() => ports.warn('save-dismissal'));
    }
    return { dismissed: true };
  };

  return {
    openRuntime,
    list,
    login,
    dismiss,
    forgetSession(sessionId: string) {
      const runtime = runtimes.get(sessionId);
      if (!runtime) return;
      const identities = [...runtime.marks.values()].map(mark => mark.identity);
      runtimes.delete(sessionId);
      for (const identity of identities) if (!hasMark(identity)) settleIdentity(identity);
      if (identities.length > 0) ports.publish();
    },
    reset() {
      const changed = [...runtimes.values()].some(runtime => runtime.marks.size > 0);
      for (const attempt of attempts.values()) attempt.controller.abort();
      runtimes.clear();
      attempts.clear();
      failedLogins.clear();
      addresses.clear();
      if (changed) ports.publish();
    },
  };
}

export type EngineMcpAuth = ReturnType<typeof createEngineMcpAuth>;
