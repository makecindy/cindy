import fs from 'node:fs';
import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import { parseSharedTaskInvitation, SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { SharedTaskClientHandoff } from '../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { createSharedTaskJournal } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { startHostSharedTasks, type SharedTaskResources } from '../assembly/shared-tasks-stage5.js';
import { createHostSharedTaskApi } from '../shared-tasks.js';

type Check = () => void;
type Connection = Awaited<ReturnType<SharedTaskResources['connect']>>;
export interface SharedTaskCutover extends Omit<SharedTaskResources, 'connect' | 'admission'> {
  client: SharedTaskClientHandoff;
  ownerGeneration(): number;
  dbEpoch(): number;
  assertTransfer(): void;
  holdGeneration(): number;
  invitations(): readonly string[];
  connection: Connection;
  acquire(check: Check): Promise<AdmissionLease>;
}

export async function cutoverSharedTasks(input: SharedTaskCutover) {
  const r = { ...input };
  const { client, connection, profile, owner, deviceId, network, db } = r;
  const { original } = client;
  const { realm, serverRoot } = network;
  const physical = fs.realpathSync.native(profile);
  const root = fs.lstatSync(physical, { bigint: true });
  const generation = connection.generation();
  const hold = r.holdGeneration();
  let starting = true;
  let hostLease = false;
  function assertIdentity() {
    r.assertOwner();
    const dir = fs.lstatSync(physical, { bigint: true });
    if (!Number.isSafeInteger(original.ownerGeneration) || !Number.isSafeInteger(original.dbEpoch) ||
        !dir.isDirectory() || !root.ino || dir.ino !== root.ino || dir.dev !== root.dev ||
        fs.realpathSync.native(profile) !== physical || fs.realpathSync.native(original.profile) !== physical ||
        !owner || owner !== original.owner || !deviceId || deviceId !== original.deviceId ||
        realm !== original.realm || network.realm !== realm || network.serverRoot !== serverRoot ||
        r.ownerGeneration() !== original.ownerGeneration || r.dbEpoch() !== original.dbEpoch ||
        input.db !== db || input.network !== network || input.credentials !== r.credentials)
      throw new Error('SharedTask original owner changed');
  }
  function retained() {
    assertIdentity();
    if (input.connection !== connection || !Number.isSafeInteger(generation) || connection.generation() !== generation ||
        connection.owner !== owner || connection.deviceId() !== deviceId || connection.realm !== realm ||
        !connection.hasCapability(SHARED_TASK_CAPABILITY)) throw new Error('SharedTask original authority changed');
    if (starting) {
      r.assertTransfer();
      if (!Number.isSafeInteger(hold) || hold !== r.holdGeneration()) throw new Error('SharedTask transfer interrupted');
    }
  }
  async function preflight() {
    retained();
    if (!db.withMemberDatabase || !r.queue || !r.interaction || !r.credentials?.encrypt || !r.credentials.decrypt ||
        !connection.close || !connection.scoped?.open || !connection.scoped.session || !connection.scoped.close)
      throw new Error('SharedTask resources unavailable');
    const rows = await createSharedTaskJournal(db).latest();
    retained();
    const { routeFor } = createHostSharedTaskApi(profile, owner, deviceId, r.credentials, network, retained);
    for (const row of rows) {
      if (row.terminal) continue;
      const route = routeFor(row.sharedTaskId);
      if (!row.snapshot || row.snapshot.ownerAccountId !== owner || row.snapshot.hostDeviceId !== deviceId ||
          (route ? route.retired || route.guest || route.hostDeviceId !== deviceId : !network.allowLegacy()))
        throw new Error('SharedTask journal cannot be transferred');
    }
    for (const link of r.invitations()) {
      const encrypted = parseAgentNetSharingInvitation(link, 'shared-task');
      if (!encrypted) {
        if (!network.allowLegacy() || !parseSharedTaskInvitation(link, serverRoot).ok)
          throw new Error('SharedTask legacy invitation unavailable');
        continue;
      }
      const { receipt, server } = encrypted;
      const route = routeFor(receipt.resourceId);
      if (route && (route.retired || route.server !== server || route.v !== receipt.v ||
          route.hostDeviceId !== receipt.hostDeviceId || route.networkId !== receipt.networkId ||
          route.region !== receipt.region || route.rootPublicKey !== receipt.rootPublicKey) ||
          !route && receipt.hostDeviceId === deviceId)
        throw new Error('SharedTask encrypted invitation unavailable');
    }
    retained();
  }
  return client.transfer(retained, preflight, async surrendered => {
    const admission = await r.acquire(surrendered);
    hostLease = true;
    let abortStart: (() => Promise<void>) | undefined;
    try {
      surrendered();
      admission.assertCurrent();
      const { stop, rollback, released, ...runtime } = await startHostSharedTasks({
        ...r, admission, assertOwner: () => starting ? surrendered() : retained(),
        async connect(check) {
          surrendered();
          check(connection.owner, deviceId, connection.realm);
          return connection;
        },
      }, { waitForRollback: true });
      abortStart = rollback;
      surrendered();
      admission.assertCurrent();
      starting = false;
      return { ...runtime, async stop() {
        try { await stop(); } finally {
          if (released()) {
            admission.release();
            hostLease = false;
          }
        }
      } };
    } catch (error) {
      await abortStart?.();
      admission.release();
      hostLease = false;
      throw error;
    }
  }, () => {
    if (hostLease) throw new Error('SharedTask host lease not released');
    assertIdentity();
  });
}
