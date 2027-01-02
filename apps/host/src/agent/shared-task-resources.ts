import { randomBytes } from 'node:crypto';
import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import { delegationRequestPolicyValid, type DelegationRequest } from '@cindy/agent-net-protocol';
import { parseSharedTaskInvitation, parseSharedTaskSnapshot, type SharedTaskSnapshot } from '@cindy/device-link';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../desktop/src/main/device-link/agentNetSharing.js';
import { readSharingVault, sharingVaultFiles, validSharingRoute } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createSharedTaskJournal, type SharedTaskJournalEntry } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { captureDomainAdmission } from '../assembly/domain-admission.js';
import type { SharedTaskResources } from '../assembly/shared-tasks-stage5.js';
import { createHostSharedTaskApi } from '../shared-tasks.js';
import { captureSharedTaskNetwork, isOriginDiscoveryServiceRoute, type SharedTaskNetworkPorts } from './shared-task-network.js';

export interface SharedTaskResourcePorts extends Omit<SharedTaskResources, 'network' | 'connect'> {
  network: SharedTaskNetworkPorts;
  assertLocked(): void;
  invitations(): readonly string[];
}

export async function createSharedTaskResources(input: SharedTaskResourcePorts) {
  const { profile, owner, deviceId, admission, db, credentials, settings, network: ports,
    assertLocked, assertOwner, invitations, queue, interaction, changed, revoke, refreshFailed } = input;
  const admit = captureDomainAdmission(profile, admission);
  function retained() {
    assertLocked();
    assertOwner();
    if (input.db !== db || input.credentials !== credentials || input.network !== ports || input.admission !== admission ||
        input.owner !== owner || input.deviceId !== deviceId || input.settings !== settings || input.profile !== profile)
      throw Error('SharedTask resources changed');
  }
  function locked() { retained(); admit(); }
  function delivery() {
    retained();
    if (typeof admission.assertDeliveryCurrent === 'function') admission.assertDeliveryCurrent();
    else admit();
  }
  locked();
  if (!owner || !deviceId || !db.withMemberDatabase || [credentials?.encrypt, credentials?.decrypt, settings?.readDeviceLinkSettings,
    settings?.updateDeviceLinkSetting, queue, interaction, changed, revoke, refreshFailed, invitations, ports?.selection,
    ports?.displayName, ports?.member, ports?.serverApi, ports?.outboundFetch, ports?.openSocket].some(f => typeof f !== 'function'))
    throw Error('SharedTask resources unavailable');
  const { check, prefetch } = captureSharedTaskNetwork(ports, deviceId, locked, delivery);
  const probe = randomBytes(32).toString('base64url');
  const cipher = credentials.encrypt(probe);
  if (!cipher || cipher === probe || credentials.decrypt(cipher) !== probe) throw Error('SharedTask credentials unavailable');
  const files = new Map<string, string | null>();
  const routes = new Map<string, AgentNetSharingRoute>();
  const origins: AgentNetSharingRoute[] = [];
  for (const version of [2, 3] as const) {
    check();
    const file = ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', `sharing-v${version}.enc`);
    const doc = readSharingVault(profile, file, version, credentials, bytes => files.set(file, bytes));
    for (const r of doc.routes) {
      if (r?.v !== version || !validSharingRoute(r, () => !r.guest && !r.retired)) throw Error('Invalid sharing vault route');
      if (r.kind !== 'shared-task') continue;
      origins.push(r);
      if (routes.has(r.resourceId)) throw Error('Ambiguous sharing route');
      routes.set(r.resourceId, r);
    }
    for (const r of doc.services ?? []) {
      if (r?.v !== version || !validSharingRoute(r, () => !r.guest && !r.retired)) throw Error('Invalid sharing vault route');
      if (r.kind === 'shared-task' && !isOriginDiscoveryServiceRoute(r)) origins.push(r);
    }
  }
  const journal = createSharedTaskJournal(db);
  const { allowLegacy, serverRoot } = ports.selection();
  async function readLedger() {
    check();
    const rows = await journal.latest();
    check();
    const closures = await db.query<{ task: string; session: string; snapshot: string | null }>(`
      SELECT p.shared_task_id AS task, p.session_id AS session, (SELECT a.snapshot FROM shared_task_events a WHERE a.shared_task_id=p.shared_task_id
        AND a.session_id=p.session_id AND a.snapshot IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS snapshot
      FROM shared_task_events p WHERE p.kind='local-close' AND p.revision=0 AND p.terminal=0`);
    check();
    const prior = new Map<string, SharedTaskSnapshot>();
    for (const c of closures) {
      const snapshot = c.snapshot && parseSharedTaskSnapshot(JSON.parse(c.snapshot));
      if (!snapshot || snapshot.ownerAccountId !== owner || snapshot.hostDeviceId !== deviceId) throw Error('SharedTask journal mismatch');
      prior.set(c.task + '\0' + c.session, snapshot);
    }
    const authorities = new Map<string, SharedTaskSnapshot>();
    for (const { sharedTaskId, sessionId, terminal, snapshot: own } of rows) {
      if (terminal) continue;
      const snapshot = own ?? prior.get(sharedTaskId + '\0' + sessionId);
      const r = routes.get(sharedTaskId);
      if (!snapshot || snapshot.status !== 'active' || snapshot.ownerAccountId !== owner || snapshot.hostDeviceId !== deviceId ||
          (r ? r.retired || r.memberId || r.guest || r.hostDeviceId !== deviceId : !allowLegacy))
        throw Error('SharedTask journal mismatch');
      authorities.set(sharedTaskId, snapshot);
    }
    return { rows, authorities };
  }
  function pending({ rows, authorities }: { rows: SharedTaskJournalEntry[]; authorities: Map<string, SharedTaskSnapshot> }) {
    check();
    const links = [...invitations()];
    for (const link of links) {
      const encrypted = parseAgentNetSharingInvitation(link, 'shared-task');
      if (!encrypted) {
        if (!allowLegacy || !parseSharedTaskInvitation(link, serverRoot).ok) throw Error('Invalid legacy invitation');
        continue;
      }
      const { receipt: v, server } = encrypted;
      const route = routes.get(v.resourceId);
      const row = rows.find(entry => entry.sharedTaskId === v.resourceId);
      if (row?.terminal || (row && authorities.get(row.sharedTaskId)?.hostDeviceId !== v.hostDeviceId) ||
          (v.hostDeviceId === deviceId && (!route || !row)) ||
          (route && (route.retired || route.server !== server || route.v !== v.v || route.hostDeviceId !== v.hostDeviceId ||
            route.region !== v.region || route.networkId !== v.networkId || route.rootPublicKey !== v.rootPublicKey)))
        throw Error('SharedTask invitation mismatch');
    }
    return links;
  }
  const original = await readLedger();
  const links = pending(original);
  const network = await prefetch(origins);
  const ledger = await readLedger();
  if (JSON.stringify([ledger.rows, [...ledger.authorities]]) !== JSON.stringify([original.rows, [...original.authorities]]) ||
      JSON.stringify(pending(ledger)) !== JSON.stringify(links))
    throw Error('SharedTask handover changed');
  for (const [file, bytes] of files) {
    if (sharingVaultFiles.read(profile, file) !== bytes) throw Error('SharedTask vault changed');
  }
  check();
  for (const route of origins) {
    if (!route.guest && !route.retired && !route.memberId && !network.member(route)) throw Error('SharedTask member unavailable');
  }
  const resources: Omit<SharedTaskResources, 'connect'> = {
    owner, deviceId, profile, db, credentials, settings, admission, network, assertOwner: retained,
    queue(...args) { check(); return queue(...args); },
    interaction(id) { check(); return interaction(id); },
    changed(id) { delivery(); changed(id); },
    revoke(id, member) { delivery(); revoke(id, member); },
    refreshFailed(error) { delivery(); refreshFailed(error); },
  };
  return {
    ...resources,
    invitations() {
      check();
      if (JSON.stringify(invitations()) !== JSON.stringify(links)) throw Error('SharedTask invitations changed');
      return [...links];
    },
    async assertMember(request: DelegationRequest) {
      check();
      const rows = await journal.latest();
      check();
      const route = createHostSharedTaskApi(profile, owner, deviceId, credentials, network, check).routeFor(request.resourceId);
      const snapshot = rows.find(r => !r.terminal && r.sharedTaskId === request.resourceId)?.snapshot;
      const grant = snapshot?.guests.find(g => g.memberId === request.scope.memberId);
      if (!snapshot || snapshot.ownerAccountId !== owner || snapshot.hostDeviceId !== deviceId || snapshot.status !== 'active' ||
          !route || route.retired || route.guest || route.memberId || route.hostDeviceId !== deviceId || !network.member(route) || request.kind !== 'shared-task' ||
          !delegationRequestPolicyValid(request, { deviceId, networkId: route.networkId }) ||
          !grant || grant.accountId !== request.scope.guestSubject || grant.version !== request.scope.memberVersion ||
          !grant.deviceIds.includes(request.guestDeviceId)) throw Error('SharedTask membership mismatch');
    },
  };
}
