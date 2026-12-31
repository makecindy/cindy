import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isPluginInstanceKey } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { captureLocalWindow, type LocalWindowAuthority } from '../m7/localPreferencesOwner.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Plugin = Pick<Runtime, 'ownerId' | 'profileDir' | 'assertCurrent' | 'assertPluginAvailable'> & {
  authorization: Pick<Runtime['authorization'], 'reuseCredential' | 'target'>;
};

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin credential authority changed');
}

export function createPluginCredentialRuntime(ports: {
  window: Omit<LocalWindowAuthority, 'admission'> & { admission(): Lease | null };
  runtime(): Plugin | null;
}) {
  return async function reuseAccount(ctx: HostIpcHandlerContext, id: string, payload: unknown) {
    const { window } = ports;
    const plugin = ports.runtime() ?? unavailable();
    const lease = window.admission() ?? unavailable();
    const { authorization } = plugin;
    if (!isPluginInstanceKey(id) || !ctx.registerReplyCheck || !plugin.ownerId || plugin.ownerId !== ctx.owner.dataOwnerId ||
        plugin.profileDir !== window.profileDir) unavailable();
    const scope = captureLocalWindow({
      ...window,
      admission: () => ({
        profile: lease.profile,
        assertCurrent() {
          if (window.admission() !== lease) unavailable();
          if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        },
      }),
    }, ctx);
    function current() {
      scope.assertDelivery();
      if (ports.runtime() !== plugin || plugin.authorization !== authorization) unavailable();
      plugin.assertCurrent();
    }
    current();
    const expected = authorization.target(id) ?? unavailable();
    function deliver() {
      current();
      if (authorization.target(id) !== expected) unavailable();
    }
    function write() {
      deliver();
      scope.assertCurrent();
      lease.assertCurrent();
      plugin.assertPluginAvailable();
    }
    ctx.registerReplyCheck(() => {
      try { deliver(); return true; } catch { return false; }
    });
    write();
    const result = await authorization.reuseCredential(id, payload, write, deliver);
    deliver();
    return result;
  };
}
