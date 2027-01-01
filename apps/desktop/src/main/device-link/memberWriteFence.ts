import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeviceLinkSettings } from './settings-store.js';
import { alignMemberPolicy, globalKey, memberFenceVersion, peerPrefix, type MemberFence } from '../localDb/orcaMemberFence.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

export { assertMemberFence, memberFenceVersion, type MemberFence } from '../localDb/orcaMemberFence.js';
export const memberWriter = new AsyncLocalStorage<MemberFence>();
export type MemberAccess = (() => void) & { fence?: MemberFence };
export class MemberPolicyUnavailable extends Error {}
export class MemberPolicyPending extends Error {}
export class MemberPolicyPublishedError extends Error {}
export function pendingMemberConfirmation(error: unknown): string {
  if (error instanceof MemberPolicyPending) return error.message;
  throw error;
}
export async function settlePublishedMemberPolicy(
  operation: Promise<unknown>,
  afterPublish: () => void,
): Promise<string | undefined> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof MemberPolicyPending) {
      afterPublish();
      return error.message;
    }
    if (error instanceof MemberPolicyPublishedError) {
      afterPublish();
      throw error;
    }
    throw error;
  }
  afterPublish();
  return undefined;
}
export function captureMemberWrite(peer: string, check: () => void, read: () => DeviceLinkSettings): MemberAccess {
  const access = getCurrentDbClientSnapshot()?.client.withMemberDatabase;
  const peerKey = peerPrefix + peer;
  try {
    if (!access) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
    check();
    const policy = read();
    if (!policy.remoteControlEnabled || policy.revokedControllers.includes(peer)) throw new Error('[PERMISSION_DENIED] Member access revoked');
    const version = access(db => { alignMemberPolicy(db, read); return memberFenceVersion(db, peerKey); });
    return Object.assign(() => {
      check();
      const current = read();
      if (!current.remoteControlEnabled || current.revokedControllers.includes(peer) ||
        current.memberEpochs?.[globalKey] !== policy.memberEpochs?.[globalKey] ||
        current.memberEpochs?.[peerKey] !== policy.memberEpochs?.[peerKey] || access(db => memberFenceVersion(db, peerKey)) !== version)
        throw new Error('[PERMISSION_DENIED] Member authority changed');
    }, { fence: { peerKey, version } });
  } catch (error) { return () => { throw error; }; }
}

export function advanceMemberEpochs(current: DeviceLinkSettings, next: DeviceLinkSettings, key: string, peer?: string) {
  const epochs = { ...current.memberEpochs };
  const changed = key === 'remoteControlEnabled' ? [globalKey] : [...new Set([
    ...current.revokedControllers.filter(id => !next.revokedControllers.includes(id)),
    ...next.revokedControllers.filter(id => !current.revokedControllers.includes(id)), ...(peer ? [peer] : []),
  ])].map(id => peerPrefix + id);
  for (const scope of changed) epochs[scope] = (epochs[scope] ?? 0) + 1;
  next.memberEpochs = epochs;
}

const processId = randomUUID();
const aligning = new WeakMap<object, Promise<Record<string, number> | null>>();
function covers(
  aligned: Record<string, number> | null | undefined,
  target: Record<string, number>,
): aligned is Record<string, number> {
  return !!aligned && Object.entries(target).every(([scope, epoch]) => (aligned[scope] ?? 0) >= epoch);
}
export function captureMemberPolicy(key: string, read: (mode?: 'published') => DeviceLinkSettings) {
  if (key !== 'remoteControlEnabled' && key !== 'revokedControllers') return;
  const owner = getCurrentDbClientSnapshot();
  return (operation: Record<string, number> | string) => {
    const retry = typeof operation === 'string';
    const changed = () => new Error('[MEMBER_CONFIRMATION_EXPIRED] Account or saved settings changed');
    if (!owner) { if (retry) throw changed(); return; }
    const prefix = processId + ':' + owner.clientEpoch + ':';
    const idFor = (epochs: Record<string, number>) => prefix + createHash('sha256')
      .update(JSON.stringify(Object.entries(epochs).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
    const id = retry ? operation : idFor(operation);
    if (!id.startsWith(prefix)) throw changed();
    const published = () => {
      const policy = read('published');
      if (retry && idFor(policy.memberEpochs ?? {}) !== id) throw changed();
      return policy;
    };
    const sync = async (): Promise<Record<string, number> | null> => {
      const deadline = performance.now() + 3000;
      for (let attempt = 1, delay = 10; ; attempt++, delay = Math.min(500, delay * 2)) {
        if (owner !== getCurrentDbClientSnapshot()) throw changed();
        if (!owner.client.withMemberDatabase) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
        try {
          let aligned: Record<string, number> | null = null;
          owner.client.withMemberDatabase(db => alignMemberPolicy(db, () => {
            const policy = published();
            aligned = { ...(policy.memberEpochs ?? {}) };
            return policy;
          }));
          if (retry || covers(aligned, operation)) return aligned;
        } catch (error) {
          if (!(error instanceof MemberPolicyUnavailable) && (error as NodeJS.ErrnoException).code !== 'SQLITE_BUSY') throw error;
        }
        const remaining = deadline - performance.now();
        if (attempt >= 16 || remaining <= 0) return null;
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
      }
    };
    if (retry) {
      return sync().then(done => { if (!done) throw new MemberPolicyPending(id); });
    }
    const prev = aligning.get(owner);
    const run = async (): Promise<Record<string, number> | null> => {
      if (prev) {
        const prior = await prev.catch(() => null);
        if (owner !== getCurrentDbClientSnapshot()) throw changed();
        if (covers(prior, operation)) return prior;
      }
      return sync();
    };
    const job = run();
    const tracked: Promise<Record<string, number> | null> = job.catch(() => null).finally(() => {
      if (aligning.get(owner) === tracked) aligning.delete(owner);
    });
    aligning.set(owner, tracked);
    return job.then(done => { if (!done) throw new MemberPolicyPending(id); });
  };
}
