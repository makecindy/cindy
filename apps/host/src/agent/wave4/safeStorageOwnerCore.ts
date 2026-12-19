import { randomUUID } from 'node:crypto';
import { type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isRendererSafeStorageOperationAllowed } from '../../../../desktop/src/shared/providerSecrets.js';
import { getHostDocumentLifetime, requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import type { SafeStorageServices } from '../../assembly/wiring/safe-storage.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Credential intent is unavailable');
}

type Operation = 'store' | 'remove';

export function createSafeStorageOwner(ports: SafeStorageServices) {
  const documents = new WeakMap<AbortSignal, Map<string, {
    key: string;
    operation: Operation;
    expires: number;
    check(): void;
  }>>();
  return (caller: HostIpcHandlerContext, operation: Operation, raw: unknown) => {
    const { owner, callerDocument } = caller;
    if (caller.caller !== 'local' || !callerDocument || !owner.dataOwnerId ||
        !caller.registerReplyCheck || isDeviceLinkInvoke() || !raw || typeof raw !== 'object') deny();
    const { key, ticket, profile } = raw as Record<string, unknown>;
    if (Object.keys(raw).length !== 3 || typeof key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(key) ||
        !isRendererSafeStorageOperationAllowed(key, operation) || typeof ticket !== 'string') deny();
    const binding = requireHostWindowBinding(caller);
    const life = getHostDocumentLifetime(caller);
    const database = getCurrentDbClientSnapshot();
    const lease = ports.admission;
    const session = ports.sessionControlAdmission?.current();
    if (!lease || !session || session.profile !== lease.profile || database?.userId !== owner.dataOwnerId) deny();
    const writable = captureHostTaskWriteAdmission(ports.taskWriteAdmission, { owner, signal: life });
    const check = () => {
      writable();
      lease.assertCurrent();
      if (ports.admission !== lease || ports.sessionControlAdmission?.current() !== session ||
          getCurrentDbClientSnapshot() !== database || captureProfileDirectory(ports.profileDir).identity !== profile) deny();
    };
    caller.signal?.throwIfAborted();
    check();
    let intents = documents.get(life);
    if (!intents) {
      intents = new Map();
      documents.set(life, intents);
    }
    const now = Date.now();
    for (const [id, value] of intents) if (value.expires <= now) intents.delete(id);
    caller.registerReplyCheck(() => {
      try {
        check();
        return binding === requireHostWindowBinding(caller) && life === getHostDocumentLifetime(caller);
      } catch { return false; }
    });
    if (ticket) {
      const intent = intents.get(ticket);
      if (!intent || intent.key !== key || intent.operation !== operation) deny();
      intents.delete(ticket);
      intent.check();
      return { ticket, granted: true };
    }
    if (intents.size >= 64) deny();
    const id = randomUUID();
    intents.set(id, { key, operation, expires: now + 30_000, check });
    return { ticket: id, granted: false };
  };
}
