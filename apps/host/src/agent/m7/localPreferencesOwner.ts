import { realpathSync } from 'node:fs';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { LocalSettingsSnapshot } from '../../../../desktop/src/main/host-window-adapters/m7LocalSettingsSnapshot.js';
import { developerConnection } from '../../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { acceptWindowTerms } from '../../assembly/credentials-preferences-stage5.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';

export interface LocalWindowAuthority {
  profileDir: string;
  admission(): DomainAdmissionLease | null;
  owner(): HostIpcOwnerStamp;
  profileHoldGeneration(): number;
  assertWritable(): void;
  localWindow(ctx: HostIpcHandlerContext): {
    document: object;
    signal: AbortSignal;
    assertCurrent(): void;
  } | null;
}

function deny(): never {
  throw new Error('[PRECONDITION_FAILED] Local window unavailable');
}

export function captureLocalWindow(ports: LocalWindowAuthority, ctx: HostIpcHandlerContext) {
  const { callerDocument, nativeHostInstance, signal } = ctx;
  if (!nativeHostInstance || !callerDocument || ctx.caller !== 'local' || !ctx.assertCallerAuthorized) deny();
  signal.throwIfAborted();
  ctx.assertCallerAuthorized();
  const original = ports.localWindow(ctx);
  if (!original) deny();
  const { document, signal: retired } = original;
  const { dataOwnerId, ownerGeneration } = ctx.owner;
  const hold = ports.profileHoldGeneration();
  const profile = realpathSync.native(ports.profileDir);
  const lease = captureDomainAdmission(profile, ports.admission());
  function assertStorageCurrent() {
    const owner = ports.owner();
    if (owner.dataOwnerId !== dataOwnerId || owner.ownerGeneration !== ownerGeneration ||
        realpathSync.native(ports.profileDir) !== profile) deny();
    lease();
  }
  function assertStorageWritable() {
    assertStorageCurrent();
    ports.assertWritable();
  }
  function assertDelivery() {
    signal.throwIfAborted();
    retired.throwIfAborted();
    ctx.assertCallerAuthorized!();
    original!.assertCurrent();
    const now = ports.localWindow(ctx);
    if (ctx.callerDocument !== callerDocument || ctx.nativeHostInstance !== nativeHostInstance ||
        !document || now?.document !== document || now.signal !== retired) deny();
    assertStorageCurrent();
  }
  function assertCurrent() {
    assertDelivery();
    ports.assertWritable();
    if (!Number.isSafeInteger(hold) || hold < 0 || ports.profileHoldGeneration() !== hold) deny();
  }
  assertDelivery();
  ctx.registerReplyCheck?.(() => {
    try { assertDelivery(); return true; } catch { return false; }
  });
  return { profile, document, signal, caller: 'window' as const, assertCurrent, assertDelivery, assertStorageWritable };
}

export interface LocalPreferencesPorts extends LocalWindowAuthority {
  settings(document: object): LocalSettingsSnapshot | null;
}

type Channel = 'analytics:legal-terms-accept' | 'local-agent:developer-connection' | 'maker:lsp-mode:set';

export function createLocalPreferencesOwner(ports: LocalPreferencesPorts) {
  return async (channel: Channel, args: readonly unknown[], ctx: HostIpcHandlerContext) => {
    const scope = captureLocalWindow(ports, ctx);
    const bridge = ports.settings(scope.document);
    if (!bridge) throw new Error('[UNSUPPORTED_CAPABILITY] Original settings writer unavailable');
    const deliver = () => {
      scope.assertDelivery();
      if (ports.settings(scope.document) !== bridge || bridge.document !== scope.document ||
          realpathSync.native(bridge.profile) !== scope.profile) deny();
      bridge.current();
    };
    const write = () => { deliver(); scope.assertCurrent(); };
    deliver();
    ctx.registerReplyCheck?.(() => {
      try { deliver(); return true; } catch { return false; }
    });
    const execute = () => {
      switch (channel) {
        case 'analytics:legal-terms-accept':
          return bridge.withWriter(write, () => {
            let snapshot: ReturnType<typeof bridge.settings>;
            return acceptWindowTerms({ ...scope, assertCurrent: write, assertDelivery: deliver },
              check => bridge.accept(check), () => {
                snapshot = bridge.settings();
                bridge.notify(snapshot, deliver);
              }, () => snapshot);
          });
        case 'maker:lsp-mode:set': {
          const enabled = args[0];
          if (typeof enabled !== 'boolean') throw new Error('INVALID_PARAMS');
          return bridge.withWriter(write, () => {
            bridge.writeLsp(enabled, write, deliver);
            return { effective: 'next-session' as const };
          });
        }
        case 'local-agent:developer-connection':
          return developerConnection(() => bridge.developerServer(), deliver);
        default: return deny();
      }
    };
    const result = await execute();
    deliver();
    return result;
  };
}
