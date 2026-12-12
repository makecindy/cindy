import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';
import type { RemoteSshDeps } from './remote-ssh.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { requireObject, requireString, requireEnum } from '../../../desktop/src/main/utils/ipcValidate.js';

export function closedSshManagementBindings(deps: RemoteSshDeps): Record<string, HostIpcBinding> {
  function current(ctx: HostIpcHandlerContext) {
    const api = deps.getSshRuntime()?.management;
    if (!api || ctx.caller !== 'local') throw createIpcError('PERMISSION_DENIED', 'SSH management requires an admitted local window');
    ctx.signal.throwIfAborted();
    ctx.assertCallerAuthorized?.();
    api.assertCurrent();
    ctx.registerReplyCheck?.(() => {
      try { api.assertCurrent(); ctx.assertCallerAuthorized?.(); return !ctx.signal.aborted; }
      catch { return false; }
    });
    return api;
  }
  const kind = (value: unknown) => requireEnum(value, ['claude-code', 'codex', 'pi'] as const, 'agentKind');
  const manager = (value: unknown) => value === undefined ? 'cc' : requireEnum(value, ['cc', 'pi'] as const, 'agent');
  const handlers: Record<string, (api: ReturnType<typeof current>, args: readonly unknown[], ctx: HostIpcHandlerContext) => unknown> = {
    'maker:remote-ssh:list': api => api.list(),
    'maker:remote-ssh:reload-config': api => api.reload(),
    'maker:remote-ssh:probe-agent': (api, [arg], ctx) => {
      const row = requireObject(arg);
      return api.probe(requireString(row.id, 'id'), kind(row.agentKind), ctx.signal);
    },
    'maker:remote-ssh:run-agent-one-shot': (api, [arg], ctx) => {
      const row = requireObject(arg);
      return api.oneShot(requireString(row.id, 'id'), kind(row.agentKind), requireString(row.prompt, 'prompt'), ctx.signal);
    },
    'maker:remote-ssh:uninstall-agent': (api, [arg], ctx) => {
      const row = requireObject(arg);
      return api.uninstall(requireString(row.id, 'id'), kind(row.agentKind), ctx.signal);
    },
    'maker:remote-ssh:cc-mgr-list-pending-upgrades': api => api.listPending(),
    'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade': (api, [arg], ctx) => {
      const row = requireObject(arg);
      return api.dismissPending(requireString(row.hostId, 'hostId'), manager(row.agent));
    },
    'maker:remote-ssh:cc-mgr-force-upgrade': (api, [arg], ctx) => {
      const row = requireObject(arg);
      return api.forceUpgrade(requireString(row.hostId, 'hostId'), manager(row.agent),
        row.sessionId === undefined ? undefined : requireString(row.sessionId, 'sessionId'), ctx.signal);
    },
  };
  return Object.fromEntries(Object.entries(handlers).map(([key, handle]) => [key, (args, ctx) => {
    const api = current(ctx);
    return api.withCaller(() => { ctx.signal.throwIfAborted(); ctx.assertCallerAuthorized?.(); }, () => handle(api, args, ctx));
  }]));
}
