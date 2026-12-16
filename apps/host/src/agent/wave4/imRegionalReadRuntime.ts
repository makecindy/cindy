import fs from 'node:fs';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { WecomGroupNotificationCore } from '../../../../desktop/src/main/wecomGroupNotificationCore.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';

const webhook = 'wecom-group-webhook-url';
const enabled = 'wecom-group-notification-enabled';
type Lease = { profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void };

export interface ImRegionalReadPorts {
  partition: {
    profile: string;
    owner: HostIpcOwnerStamp;
    realm: 'cn' | 'global';
    credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'decrypt'>;
    assertCurrent(): void;
  };
  admission(): Lease | null;
  readOwnerStamp(): HostIpcOwnerStamp;
  readRealm(): string | null;
  isOwnerBoundaryPending(): boolean;
}

function refuse(): never {
  throwIpcError('PRECONDITION_FAILED', 'Regional notification state unavailable');
}

function project(stored: string | null, marker: string | null) {
  const absent = { configured: false, enabled: false };
  if (marker !== null && marker !== 'true' && marker !== 'false') refuse();
  if (stored === null) return marker === null ? absent : refuse();
  function validated(url: string) {
    const core = new WecomGroupNotificationCore(refuse, {
      read: name => name === webhook ? url : name === enabled ? marker : refuse(),
      write: refuse, remove: refuse,
    });
    if (!url || url.startsWith('{')) refuse();
    const state = core.getState();
    return state.configured ? state : refuse();
  }
  if (!stored.startsWith('{')) return validated(stored);
  const record = JSON.parse(stored);
  if (record.version !== 1 || typeof record.next !== 'string' ||
      (record.previous !== null && typeof record.previous !== 'string') ||
      (record.marker !== null && record.marker !== 'false')) refuse();
  const next = validated(record.next);
  const previous = record.previous === null ? absent : validated(record.previous);
  if (marker === 'true') return next;
  return marker === record.marker ? previous : refuse();
}

function directoryId(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino) refuse();
  return stat.dev + ':' + stat.ino;
}

export function createImRegionalReadRuntime(ports: ImRegionalReadPorts) {
  const { partition } = ports;
  const { profile, realm, credentials } = partition;
  const owner = { ...partition.owner };
  if (!owner.dataOwnerId || !path.isAbsolute(profile) || (realm !== 'cn' && realm !== 'global')) refuse();
  const ownerKey = dataOwnerStorageKey(owner.dataOwnerId);
  const root = directoryId(profile) ?? refuse();
  const storage = path.join(profile, 'safe-storage');
  let storageId = directoryId(storage);

  function read(ctx: HostIpcHandlerContext) {
    const { callerDocument, signal, registerReplyCheck } = ctx;
    if (!callerDocument || ctx.caller !== 'local' || !ctx.assertCallerAuthorized || !registerReplyCheck) refuse();
    const lifetime = getHostDocumentLifetime(ctx);
    const lease = ports.admission() ?? refuse();
    const readStorageId = storageId ?? directoryId(storage);
    function check() {
      if (signal.aborted || lifetime.aborted || ctx.signal !== signal || ctx.callerDocument !== callerDocument ||
          getHostDocumentLifetime(ctx) !== lifetime || ports.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(ctx.owner, owner) || !matchesHostIpcOwnerStamp(ports.readOwnerStamp(), owner) ||
          ports.partition !== partition || partition.credentials !== credentials || partition.profile !== profile ||
          !matchesHostIpcOwnerStamp(partition.owner, owner) || partition.realm !== realm || ports.readRealm() !== realm ||
          ports.admission() !== lease || lease.profile !== profile || fs.realpathSync.native(getUserDataDir()) !== profile ||
          directoryId(profile) !== root || directoryId(storage) !== readStorageId) refuse();
      ctx.assertCallerAuthorized!();
      partition.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    check();
    storageId ??= readStorageId;
    const pin = pinDirectory(profile, profile, { allowChildChanges: true });
    try {
      if (pin.stat.dev + ':' + pin.stat.ino !== root) refuse();
      const store = createOwnerScopedImSecretStore({
        userDataDir: () => pin.path, ownerStorageKey: () => ownerKey,
        readOnlyRecovery: true, isAvailable() { check(); return true; }, encrypt: refuse,
        decrypt(encoded) {
          if (!encoded || Buffer.from(encoded, 'base64').toString('base64') !== encoded) refuse();
          check();
          const value = credentials.decrypt(encoded);
          if (typeof value !== 'string' || !value) refuse();
          check();
          return value;
        },
      });
      function revision(name: string) {
        const file = store.scopedSecretPath(name) ?? refuse();
        const legacy = path.join(path.dirname(file), name + '.enc');
        for (const other of [file + '.bak', legacy, legacy + '.bak']) {
          if (fs.lstatSync(other, { bigint: true, throwIfNoEntry: false })) refuse();
        }
        const primary = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (primary && (!primary.isFile() || primary.nlink !== 1n)) refuse();
        const token = store.revision(name);
        if ((token === 'missing') !== !primary) refuse();
        return primary ? [token, primary.dev, primary.ino, primary.ctimeNs].join(':') : token;
      }
      const first = revision(webhook);
      const second = revision(enabled);
      function value(name: string, token: string) {
        const result = store.secrets.readResult?.(name) ?? refuse();
        if (result.kind === 'error' || (result.kind === 'missing') !== (token === 'missing')) refuse();
        return result.kind === 'value' ? result.value : null;
      }
      const state = project(value(webhook, first), value(enabled, second));
      check();
      if (first !== revision(webhook) || second !== revision(enabled)) refuse();
      check();
      registerReplyCheck(() => {
        try { check(); return true; } catch { return false; }
      });
      return state;
    } finally { pin.close(); }
  }

  return { getState(ctx: HostIpcHandlerContext) {
    try { return read(ctx); } catch { return refuse(); }
  } };
}
