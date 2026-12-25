import { createHash } from 'node:crypto';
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
const LOGIN_START_TIMEOUT_MS = 30_000;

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
  serverName: string;
  reason: 'expired' | 'required';
  state: 'needs-login' | 'reopen-task';
  dismissed: boolean;
}

interface Runtime {
  context: McpAuthRuntimeContext;
  scope: { isCurrent(): boolean };
  live: boolean;
  marks: Map<string, Mark>;
  revisions: Map<string, number>;
}

interface Attempt {
  controller: AbortController;
}

const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

function displayName(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, MAX_SERVICE_NAME) || 'MCP';
}

function browserUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function createEngineMcpAuth(ports: EngineMcpAuthPorts) {
  const runtimes = new Map<string, Runtime>();
  const attempts = new Map<string, Attempt>();
  const failedLogins = new Set<string>();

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

  const resolveIdentity = async (runtime: Runtime, serverName: string): Promise<string> =>
    identify(runtime, serverName, await runtime.context.resolveConnection(serverName).catch(() => {
      ports.warn('resolve-connection');
      return null;
    }));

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
    const mark = runtime.marks.get(serverName);
    if (mark) {
      if (attempts.has(mark.identity)) {
        confirmLogin(mark.identity, runtime);
        return;
      }
      removeMark(runtime, serverName);
      forgetDismissal(mark.identity);
      ports.publish();
      return;
    }
    const serviceKey = digest(runtime.context.engine, runtime.context.remoteHostId ?? '', serverName);
    const mayMatch = Object.values(ports.readDismissed()).includes(serviceKey)
      || [...runtimes.values()].some(item => !item.live
        && [...item.marks.values()].some(candidate => candidate.serviceKey === serviceKey));
    if (!mayMatch) return;
    const identity = await resolveIdentity(runtime, serverName);
    if (!isCurrent(runtime) || runtime.revisions.get(serverName) !== revision) return;
    forgetDismissal(identity);
    let changed = false;
    for (const item of runtimes.values()) {
      if (item.live) continue;
      for (const [name, candidate] of [...item.marks]) {
        if (candidate.identity === identity) changed = !!removeMark(item, name) || changed;
      }
    }
    if (changed) ports.publish();
  };

  const observeLapse = async (
    runtime: Runtime, serverName: string, reason: Mark['reason'], revision: number,
  ): Promise<void> => {
    const existing = runtime.marks.get(serverName);
    if (existing && (existing.state === 'needs-login' || reason === 'required')) return;
    const identity = existing?.identity ?? await resolveIdentity(runtime, serverName);
    if (!isCurrent(runtime) || runtime.revisions.get(serverName) !== revision) return;
    runtime.marks.set(serverName, {
      identity,
      serviceKey: digest(runtime.context.engine, runtime.context.remoteHostId ?? '', serverName),
      serverName,
      reason,
      state: 'needs-login',
      dismissed: identity in ports.readDismissed(),
    });
    ports.publish();
  };

  const openRuntime = (context: McpAuthRuntimeContext): McpAuthRuntime => {
    const runtime: Runtime = {
      context, scope: ports.captureScope(), live: true, marks: new Map(), revisions: new Map(),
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
            : candidates(mark.identity).length > 0 ? 'login' : 'start-task';
        notices.set(id, {
          id,
          service: displayName(mark.serverName),
          engine,
          reason: mark.reason,
          state: reopen ? 'reopen-task' : waiting ? 'waiting' : 'needs-login',
          action,
          computer: remoteHostId ? ports.sshHostName(remoteHostId) : null,
          loginFailed: !reopen && failedLogins.has(mark.identity),
          sessionIds: [sessionId],
        });
      }
    }
    return [...notices.values()];
  };

  const login = async (id: string, preferredSessionId?: string): Promise<{ status: EngineMcpAuthLoginStatus }> => {
    if (attempts.has(id)) return { status: 'waiting' };
    if (!ports.canOpenBrowser()) return { status: 'open-failed' };
    const runtime = candidates(id, preferredSessionId)[0];
    const mark = runtime && [...runtime.marks.values()].find(item => item.identity === id);
    if (!runtime || !mark) return { status: hasMark(id) ? 'task-not-running' : 'unavailable' };
    const scope = ports.captureScope();
    const attempt: Attempt = { controller: new AbortController() };
    const active = () => attempts.get(id) === attempt && scope.isCurrent() && isCurrent(runtime);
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
    const url = browserUrl(started.authorizationUrl);
    if (!url || !active()) return fail('unavailable', 'login-start');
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
      if (changed) ports.publish();
    },
  };
}

export type EngineMcpAuth = ReturnType<typeof createEngineMcpAuth>;
