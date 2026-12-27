import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { checkRemoteCodexAuth, pushRemoteCodexAuth, type RemoteHost } from '@cindy/maker-remote-ssh';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { selectDesktopCodexAuth, sshCodexAuthActions } from '../../../../desktop/src/main/remote-ssh/sshCodexAuthCore.js';
import { withReadySshHost } from '../../../../desktop/src/main/remote-ssh/sshConnectedPathCore.js';
import { captureCodexAuthFile, comparableSshPath } from '../../../../desktop/src/main/remote-ssh/sshLocalFileCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureSshActionTarget } from '../../ssh/explicit-action.js';
import type { CodexDaemonRestart } from '../../ssh/owned-proxy.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';

interface StatusPorts extends SessionRequestPorts {
  profileDir: string;
  homeDir: string;
  accountInfo(): { homedir: string; cliAuthPath: string };
  pool(): ReturnType<typeof createHostSshPool> | null;
  restart?(): ((host: RemoteHost, version: string, admit: () => void) => Promise<CodexDaemonRestart>) | null;
}

export const SSH_CODEX_SYNC_CHANNEL = 'maker:remote-ssh:sync-codex-auth';

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original Codex status source unavailable');
}

function readOnly(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Codex status cannot update credentials');
}

function localStatus(managed: string, system: string, publish?: (host: Pick<RemoteHost, 'exec'>, content: string) => Promise<void>) {
  const checks: Array<() => void> = [];
  const current = () => {
    try { for (const check of checks) check(); }
    catch { unavailable(); }
  };
  async function select(admit: () => void) {
    admit();
    try {
      let exists = false;
      for (const file of [managed, system]) {
        const snapshot = captureCodexAuthFile(file, system);
        checks.push(snapshot ? snapshot.check : () => { if (captureCodexAuthFile(file, system)) unavailable(); });
        if (snapshot?.size) { exists = true; break; }
      }
      const selected = await selectDesktopCodexAuth(managed, system, admit, publish ?? readOnly);
      if (!!selected !== exists) unavailable();
      if (selected) checks.push(selected.current);
      current();
      return selected ? { current, publish: publish ? selected.publish : readOnly } : null;
    } catch { unavailable(); }
  }
  return { current, select };
}

export function createSshCodexStatus(ports: StatusPorts) {
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    const sync = operation === SSH_CODEX_SYNC_CHANNEL;
    if (!sync && operation !== 'maker:remote-ssh:check-codex-auth') return null;
    const restart = sync ? ports.restart?.() ?? null : null;
    if (sync && !restart) readOnly();
    const registration = scope.registration;
    const { connection, document, owner } = registration;
    const signal = AbortSignal.any([getHostDocumentLifetime(ctx), ctx.signal, scope.signal, registration.signal]);
    const { registerReplyCheck, assertCallerAuthorized } = ctx;
    const lease = ports.admission();
    const db = getCurrentDbClientSnapshot();
    const pool = ports.pool();
    const generation = ports.holdGeneration();
    const profile = ports.profileDir;
    const home = ports.homeDir;
    const { cliAuthPath } = ports.accountInfo();
    if (!lease || !pool || !db || !owner.dataOwnerId || db.userId !== owner.dataOwnerId ||
        !connection || !document || !registerReplyCheck || !assertCallerAuthorized ||
        !path.isAbsolute(home) || !path.isAbsolute(profile) || !path.isAbsolute(cliAuthPath) ||
        path.basename(cliAuthPath) !== 'auth.json' || realpathSync.native(profile) !== lease.profile) unavailable();
    let completed = false;
    let publishing = false;
    let version: string | undefined;
    const local = localStatus(path.join(lease.profile, 'codex-home', 'auth.json'), cliAuthPath, sync ? async (host, content) => {
      publishing = true;
      try {
        await pushRemoteCodexAuth(host, content);
        version = createHash('sha256').update(content).digest('hex');
      } finally { publishing = false; }
    } : undefined);
    const current = () => {
      signal.throwIfAborted();
      const now = getActiveDataOwnerPushStamp();
      const account = ports.accountInfo();
      if (ctx.caller !== 'local' || getDeviceLinkInvokeContext() || ctx.callerDocument !== document ||
          scope.registration !== registration || registration.connection !== connection || isAppSessionBoundaryPending() ||
          now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration ||
          ctx.owner.dataOwnerId !== now.dataOwnerId || ctx.owner.ownerGeneration !== now.ownerGeneration ||
          db !== getCurrentDbClientSnapshot() || ports.admission() !== lease || ports.pool() !== pool ||
          ports.profileDir !== profile || realpathSync.native(profile) !== lease.profile ||
          realpathSync.native(getUserDataDir()) !== lease.profile ||
          ports.homeDir !== home || comparableSshPath(account.homedir) !== comparableSshPath(home) ||
          account.cliAuthPath !== cliAuthPath || (sync && ports.restart?.() !== restart)) unavailable();
      assertCallerAuthorized();
      scope.assertCurrent();
      pool.assertReplyIdentity();
      if (completed && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else {
        scope.assertBeforeCommit();
        lease.assertCurrent();
        if (generation !== ports.holdGeneration()) unavailable();
      }
      local.current();
    };
    current();
    let used = false;
    return async (payload: unknown) => {
      if (used) unavailable();
      used = true;
      const id = requireString(requireObject(payload).id, 'id');
      return withReadySshHost(id, current, pool.get, async host => {
        const key = await host.captureReadyHostKey();
        current();
        const target = await captureSshActionTarget(pool, host);
        return () => { key.assertCurrent(); target.assertTarget(); };
      }, async (host, check) => {
        const actions = sshCodexAuthActions({
          id, async exec(command, options) {
            const commit = () => { if (publishing) completed = true; };
            const result = await host.exec(command, {
              ...options,
              signal,
              maxOutputBytes: 4096,
              beforeDispatch() { options?.beforeDispatch?.(); if (options?.input == null) commit(); },
              beforeInput() { options?.beforeInput?.(); commit(); },
            });
            if (result.exitCode !== 0 || result.truncated || result.signal) throw new Error('Status failed');
            if (!sync) completed = true;
            return result;
          },
        }, check, { select: local.select, inspect: checkRemoteCodexAuth, restart: restart ? async (_connection, assertCurrent) => {
          assertCurrent();
          if (!version) unavailable();
          const outcome = await restart(host, version, assertCurrent);
          assertCurrent();
          return outcome;
        } : readOnly });
        const status = sync ? await actions.sync() : await actions.check();
        check();
        registerReplyCheck(() => {
          try { check(); return true; } catch { return false; }
        });
        return status;
      });
    };
  };
}
