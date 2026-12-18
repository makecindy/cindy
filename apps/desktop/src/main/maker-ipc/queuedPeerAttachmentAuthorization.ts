import { parsePeerAttachmentRef, isScopedPeer } from '@cindy/device-link';
import { collectQueuedAttachmentRefs } from '../../shared/queuedAttachmentRefs.js';

export interface QueuedPeerIdentity {
  ownerId: string;
  accountId: string;
  deviceId: string;
  controlVersion: number;
  deviceVersion: number;
}

export interface QueuedPeerAttachmentGrant extends QueuedPeerIdentity {
  ref: string;
}

const ITEM_GRANTS = Symbol('queued peer attachment grants');
export const QUEUED_PEER_ATTACHMENT_GRANTS = Symbol('dispatch queued peer attachment grants');

type AuthorizedItem = { [ITEM_GRANTS]?: readonly QueuedPeerAttachmentGrant[] };

export function queuedPeerAttachmentRefs(item: unknown): Set<string> {
  const contextFiles = (item as { contextFiles?: unknown } | null)?.contextFiles;
  return new Set([...collectQueuedAttachmentRefs(item), ...collectQueuedAttachmentRefs({ files: contextFiles })]
    .filter(ref => parsePeerAttachmentRef(ref) !== null));
}

export function readQueuedPeerAttachmentGrants(item: object): QueuedPeerAttachmentGrant[] {
  const refs = queuedPeerAttachmentRefs(item);
  return ((item as AuthorizedItem)[ITEM_GRANTS] ?? []).filter(grant => refs.has(grant.ref));
}

export function setQueuedPeerAttachmentGrants(item: object, grants: readonly QueuedPeerAttachmentGrant[]): void {
  const refs = queuedPeerAttachmentRefs(item);
  if (refs.size) (item as AuthorizedItem)[ITEM_GRANTS] = grants.filter(grant => refs.has(grant.ref));
  else delete (item as AuthorizedItem)[ITEM_GRANTS];
}

export function clearProjectedPeerAttachmentGrants(item: object): void {
  delete (item as AuthorizedItem)[ITEM_GRANTS];
}

export function bindQueuedPeerAttachmentGrants(item: object, identity?: QueuedPeerIdentity, previous?: object): void {
  const previousRefs = queuedPeerAttachmentRefs(previous);
  const retained = previous ? readQueuedPeerAttachmentGrants(previous) : [];
  const added = identity ? [...queuedPeerAttachmentRefs(item)]
    .filter(ref => !previousRefs.has(ref))
    .map(ref => ({ ...identity, ref })) : [];
  setQueuedPeerAttachmentGrants(item, [...retained, ...added]);
}

export function preserveQueuedPeerAttachmentGrants(previous: object, replacement: object): void {
  setQueuedPeerAttachmentGrants(replacement, (replacement as AuthorizedItem)[ITEM_GRANTS]
    ?? readQueuedPeerAttachmentGrants(previous));
}

function sameGrant(a: QueuedPeerAttachmentGrant, b: QueuedPeerAttachmentGrant): boolean {
  return a.ref === b.ref && a.ownerId === b.ownerId && a.accountId === b.accountId && a.deviceId === b.deviceId
    && a.controlVersion === b.controlVersion && a.deviceVersion === b.deviceVersion;
}

export function combineQueuedPeerAttachmentGrants(items: readonly object[]): QueuedPeerAttachmentGrant[] {
  const byRef = new Map<string, QueuedPeerAttachmentGrant | null>();
  for (const item of items) {
    const grants = readQueuedPeerAttachmentGrants(item);
    for (const ref of queuedPeerAttachmentRefs(item)) {
      const candidates = grants.filter(grant => grant.ref === ref);
      const grant = candidates[0];
      const previous = byRef.get(ref);
      byRef.set(ref, grant && candidates.every(candidate => sameGrant(grant, candidate))
        && (previous === undefined || previous !== null && sameGrant(previous, grant)) ? grant : null);
    }
  }
  return [...byRef.values()].filter((grant): grant is QueuedPeerAttachmentGrant => grant !== null);
}

export function readPersistedQueuedPeerAttachmentGrants(value: unknown): QueuedPeerAttachmentGrant[] {
  if (!Array.isArray(value)) return [];
  const grants: QueuedPeerAttachmentGrant[] = [];
  const refs = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 6
      || typeof entry.ref !== 'string' || !parsePeerAttachmentRef(entry.ref)
      || typeof entry.ownerId !== 'string' || !entry.ownerId
      || typeof entry.accountId !== 'string' || !entry.accountId
      || typeof entry.deviceId !== 'string' || !entry.deviceId || isScopedPeer(entry.deviceId)
      || !Number.isSafeInteger(entry.controlVersion) || entry.controlVersion < 0
      || !Number.isSafeInteger(entry.deviceVersion) || entry.deviceVersion < 0
      || refs.has(entry.ref)) return [];
    refs.add(entry.ref);
    grants.push({ ref: entry.ref, ownerId: entry.ownerId, accountId: entry.accountId, deviceId: entry.deviceId,
      controlVersion: entry.controlVersion, deviceVersion: entry.deviceVersion });
  }
  return grants;
}
