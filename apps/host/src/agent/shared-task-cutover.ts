import fs from 'node:fs';
import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import { parseSharedTaskInvitation, parseSharedTaskSnapshot, SHARED_TASK_CAPABILITY, type SharedTaskSnapshot } from '@cindy/device-link';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { SharedTaskClientHandoff } from '../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { createSharedTaskJournal } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { startHostSharedTasks, type SharedTaskResources } from '../assembly/shared-tasks-stage5.js';
import { createHostSharedTaskApi } from '../shared-tasks.js';

type Check = () => void;
type Connection = Awaited<ReturnType<SharedTaskResources['connect']>>;
interface CutoverSources extends Omit<SharedTaskResources, 'connect' | 'admission'> {
  ownerGeneration(): number;
  dbEpoch(): number;
  assertTransfer(): void;
  holdGeneration(): number;
  invitations(): readonly string[];
  connection: Connection;
}
export interface SharedTaskCutover extends CutoverSources {
  mode?: 'exclusive';
  client: SharedTaskClientHandoff;
  acquire(check: Check): Promise<AdmissionLease>;
}

export interface BorrowedSharedTaskCutover extends CutoverSources {
  mode: 'borrowed';
  retirement: {
    readonly id: string;
    readonly profile: string;
    readonly owner: string;
    readonly deviceId: string;
    readonly realm: string;
    assertCurrent(): void;
  };
  connection: Connection & {
    phase(): 'idle' | 'connecting' | 'online' | 'closed';
    start(beforeHello: Check): Promise<void>;
  };
  prepareMembers?(check: Check): Promise<void>;
  borrow(check: Check): Promise<{ admission: SharedTaskResources['admission']; releaseBorrow(): void }>;
}
export type SharingTransfer = SharedTaskCutover | BorrowedSharedTaskCutover;

export async function cutoverSharedTasks(input: SharingTransfer) {
  const r = { ...input };
  const { connection, profile, owner, deviceId, network, db } = r;
  const borrowed = r.mode === 'borrowed' ? r : undefined;
  const proof = borrowed?.retirement;
  const prepareMembers = borrowed?.prepareMembers;
  const receiptId = proof?.id;
  const original = r.mode === 'borrowed'
    ? { profile, owner, deviceId, realm: network.realm, ownerGeneration: r.ownerGeneration(), dbEpoch: r.dbEpoch() }
    : r.client.original;
  const { realm, serverRoot } = network;
  const physical = fs.realpathSync.native(profile);
  const root = fs.lstatSync(physical, { bigint: true });
  let generation = borrowed ? undefined : connection.generation();
  const hold = r.holdGeneration();
  let starting = true;
  let hostLease = false;
  function assertIdentity() {
    r.assertOwner();
    if (borrowed) {
      if (input.mode !== 'borrowed' || input.retirement !== proof || !proof || !receiptId?.trim() ||
          proof.id !== receiptId || proof.owner !== owner || proof.realm !== realm || proof.deviceId !== deviceId ||
          proof.profile !== physical) throw new Error('SharedTask retirement unavailable');
      proof.assertCurrent();
    }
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
    if (input.connection !== connection || connection.owner !== owner || connection.realm !== realm)
      throw new Error('SharedTask connection changed');
    if (!borrowed || generation !== undefined) {
      if (!Number.isSafeInteger(generation) || connection.generation() !== generation ||
          connection.deviceId() !== deviceId || !connection.hasCapability(SHARED_TASK_CAPABILITY) ||
          borrowed && borrowed.connection.phase() !== 'online') throw new Error('SharedTask original authority changed');
    }
    if (starting) {
      r.assertTransfer();
      if (!Number.isSafeInteger(hold) || hold !== r.holdGeneration()) throw new Error('SharedTask transfer interrupted');
    }
  }
  function assertIdle() {
    if (borrowed && (borrowed.connection.phase() !== 'idle' || typeof borrowed.connection.start !== 'function'))
      throw new Error('SharedTask transport already started');
  }
  function checkStructure() {
    assertIdle();
    retained();
    if (!db.withMemberDatabase || !r.queue || !r.interaction || !r.credentials?.encrypt || !r.credentials.decrypt ||
        !connection.close || !connection.generation || !connection.deviceId || !connection.hasCapability ||
        !connection.scoped?.open || !connection.scoped.session || !connection.scoped.close)
      throw new Error('SharedTask resources unavailable');
  }
  async function preflight() {
    checkStructure();
    const rows = await createSharedTaskJournal(db).latest();
    retained();
    const closures = await db.query<{ task: string; session: string; snapshot: string | null }>(`
      SELECT p.shared_task_id AS task, p.session_id AS session, (SELECT a.snapshot FROM shared_task_events a WHERE a.shared_task_id=p.shared_task_id
        AND a.session_id=p.session_id AND a.snapshot IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS snapshot
      FROM shared_task_events p WHERE p.kind='local-close' AND p.revision=0 AND p.terminal=0`);
    retained();
    const prior = new Map<string, SharedTaskSnapshot>();
    for (const closure of closures) {
      const snapshot = closure.snapshot && parseSharedTaskSnapshot(JSON.parse(closure.snapshot));
      if (!snapshot || snapshot.ownerAccountId !== owner || snapshot.hostDeviceId !== deviceId)
        throw new Error('SharedTask journal cannot be transferred');
      prior.set(closure.task + '\0' + closure.session, snapshot);
    }
    const { routeFor } = createHostSharedTaskApi(profile, owner, deviceId, r.credentials, network, retained);
    for (const row of rows) {
      if (row.terminal) continue;
      const snapshot = row.snapshot ?? prior.get(row.sharedTaskId + '\0' + row.sessionId);
      const route = routeFor(row.sharedTaskId);
      if (!snapshot || snapshot.ownerAccountId !== owner || snapshot.hostDeviceId !== deviceId ||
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
    assertIdle();
  }
  async function acquire(check: Check) {
    if (r.mode === 'borrowed') {
      const loan = await r.borrow(check);
      if (typeof loan.releaseBorrow !== 'function') throw new Error('SharedTask borrow unavailable');
      return { admission: loan.admission, release: () => loan.releaseBorrow() };
    }
    const lease = await r.acquire(check);
    return { admission: lease, release: () => lease.release() };
  }
  async function start(surrendered: Check) {
    const claim = await acquire(surrendered);
    const { admission } = claim;
    function release() {
      if (!hostLease) return;
      claim.release();
      hostLease = false;
    }
    hostLease = true;
    let abortStart: (() => Promise<void>) | undefined;
    try {
      surrendered();
      assertIdle();
      admission.assertCurrent();
      const { stop, rollback, released, ...runtime } = await startHostSharedTasks({
        ...r, admission, assertOwner: () => starting ? surrendered() : retained(),
        async connect(check) {
          surrendered();
          if (borrowed) await preflight();
          check(connection.owner, deviceId, connection.realm);
          return connection;
        },
      }, {
        waitForRollback: true,
        prepare: prepareMembers && (async check => {
          assertIdle();
          await prepareMembers(check);
          assertIdle();
        }),
        activate: borrowed && (async beforeHello => {
          assertIdle();
          let epoch: number | undefined;
          await borrowed.connection.start(() => {
            beforeHello();
            const current = connection.generation();
            if (borrowed.connection.phase() !== 'connecting' || !Number.isSafeInteger(current))
              throw new Error('SharedTask invalid handshake');
            epoch = current;
          });
          if (epoch === undefined) throw new Error('SharedTask handshake unavailable');
          generation = epoch;
          surrendered();
        }),
      });
      abortStart = rollback;
      surrendered();
      admission.assertCurrent();
      starting = false;
      return { ...runtime, assertRetained: retained,
        async rollback() { await rollback(); release(); },
        async stop() {
          try { await stop(); } finally { if (released()) release(); }
        },
      };
    } catch (error) {
      await abortStart?.();
      release();
      throw error;
    }
  }
  if (r.mode === 'borrowed') {
    checkStructure();
    return start(retained);
  }
  return r.client.transfer(retained, preflight, start, () => {
    if (hostLease) throw new Error('SharedTask host lease not released');
    assertIdentity();
  });
}
