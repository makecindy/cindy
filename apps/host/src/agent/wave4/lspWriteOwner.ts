import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { LockedPublication } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { inspectSettingsJson } from '../../../../desktop/src/main/maker-host/inspect-settings-json.js';
import { createLspSettingsOwner } from '../../../../desktop/src/main/maker-host/lspSettingsOwnerCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';

interface LspWritePorts extends SessionRequestPorts {
  readonly profileDir: string;
  readonly log: Parameters<typeof createLspSettingsOwner>[1];
  exclusive?(): {
    readonly profile: string;
    readonly lease: NonNullable<ReturnType<SessionRequestPorts['admission']>>;
    assertCurrent(): void;
  } | null;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original LSP settings writer unavailable');
}

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) unavailable();
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
}

export function createLspWriteOwner(ports: LspWritePorts) {
  const profile = ports.profileDir;
  const file = path.join(profile, 'lsp-mode-settings.json');
  const settings = createLspSettingsOwner(() => profile, ports.log, 'host');

  return async (ctx: HostIpcHandlerContext, scope: SessionRequestScope, enabled: unknown, publishLocked?: LockedPublication) => {
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'lsp mode enabled required (boolean)');
    const lease = ports.admission();
    const proof = ports.exclusive?.();
    if (!lease || !proof) throwIpcError('UNSUPPORTED_CAPABILITY', 'Exclusive LSP writer required');
    const db = getCurrentDbClientSnapshot();
    const generation = ports.holdGeneration();
    const registration = scope.registration;
    const { document, connection, owner } = registration;
    const { dataOwnerId, ownerGeneration } = owner;
    const { assertCallerAuthorized, registerReplyCheck } = ctx;
    if (!path.isAbsolute(profile) || !db || !dataOwnerId || db.userId !== dataOwnerId || !connection || !document ||
        !assertCallerAuthorized || !registerReplyCheck || !Number.isSafeInteger(generation) || generation < 0) unavailable();
    const signal = AbortSignal.any([getHostDocumentLifetime(ctx), ctx.signal, scope.signal, registration.signal]);

    const caller = () => {
      const now = getActiveDataOwnerPushStamp();
      if (ctx.caller !== 'local' || getDeviceLinkInvokeContext() || isAppSessionBoundaryPending() ||
          ctx.callerDocument !== document || scope.registration !== registration || registration.connection !== connection ||
          now.dataOwnerId !== dataOwnerId || now.ownerGeneration !== ownerGeneration ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          getCurrentDbClientSnapshot() !== db || ports.admission() !== lease || ports.profileDir !== profile ||
          realpathSync.native(getUserDataDir()) !== lease.profile || ports.exclusive?.() !== proof ||
          proof.profile !== lease.profile || proof.lease !== lease) unavailable();
      assertCallerAuthorized();
      scope.assertCurrent();
      proof.assertCurrent();
    };
    const writable = () => {
      scope.assertBeforeCommit();
      if (ports.holdGeneration() !== generation) unavailable();
    };
    const writer = settings.captureWriter({ lease, signal, assertCallerCurrent: caller, assertWritable: writable });
    const original = revision(file);
    const unchanged = () => { if (revision(file) !== original) unavailable(); };
    const admit = () => {
      writer.assertDeliveryCurrent();
      lease.assertCurrent();
      writable();
      unchanged();
    };

    await withCrossProcessLock(file + '.lock', { label: 'lsp-mode-settings', waitMs: 12_000, beforeAttempt: admit },
      async status => {
        if (!status.held) unavailable();
        admit();
        const before = inspectSettingsJson(file, raw => raw);
        if (before.status !== 'ready' || before.missing !== (original === null) ||
            Object.keys(before.raw).some(key => key !== 'enabled') ||
            ('enabled' in before.raw && typeof before.raw.enabled !== 'boolean')) unavailable();
        const commit = () => writer.writeLspModeEnabled(enabled, unchanged);
        if (publishLocked) {
          if ('enabled' in before.raw) unavailable();
          await publishLocked(commit);
        } else commit();
        const published = revision(file);
        const saved = settings.inspectLspModeSettings();
        if (!published || revision(file) !== published || saved.status !== 'ready' ||
            saved.sources.enabled === 'default' || saved.value.enabled !== enabled) unavailable();
      }, signal);
    writer.assertDeliveryCurrent();
    registerReplyCheck(() => {
      try { writer.assertDeliveryCurrent(); return true; } catch { return false; }
    });
    return { effective: 'next-session' as const };
  };
}
