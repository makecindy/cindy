import type { PeerLinks } from '@cindy/agent-net';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import type { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import type { HostDeviceLinkPorts } from '../device-link.js';
import { denyDeviceRead, type DeviceReviewSource, type ReviewPool } from '../agent/deviceGitReviewCore.js';
import { deviceReviewTransport, type ReviewAccess } from '../agent/deviceReviewTransportCore.js';
import type { WorktreesServices } from './wiring/worktrees.js';
import { assembleDeviceGitReviewReads } from './git-review-commands-stage5.js';

type Source = Pick<WorktreesServices, 'getWorktreeLifecycle' | 'hostWriteRefusal' | 'hostSsh' | 'admission' | 'profileDir'>;
type Device = Pick<HostDeviceLinkPorts, 'businessWriteHold' | 'profileHoldGeneration' | 'profileDir' | 'worktree' | 'canRegister'>;
const sources = new WeakMap<Source['hostWriteRefusal'], Source>();

export function wireGitReviewSource(ports: Source) {
  if (typeof ports.hostWriteRefusal === 'function') sources.set(ports.hostWriteRefusal, ports);
  return { getWorktree: () => ports.getWorktreeLifecycle(), getSshPool: () => ports.hostSsh?.pool ?? null };
}

function reviewSource(deps: Device, current: () => boolean): DeviceReviewSource {
  const key = deps.businessWriteHold;
  const source = key && sources.get(key);
  const generation = deps.profileHoldGeneration;
  if (!source || !key || !generation || !source.admission) denyDeviceRead();
  const { profileDir, admission: lease } = source;
  const { worktree } = deps;
  return {
    profileDir, lease, holdGeneration: generation, held: () => !!key(),
    current: () => current() && deps.canRegister() && sources.get(key) === source && source.admission === lease &&
      source.profileDir === deps.profileDir && source.getWorktreeLifecycle() === worktree && deps.worktree === worktree,
    pool: capturePool(source),
  };
}

function capturePool(source: Source) {
  let resolve: (() => ReviewPool | null) | undefined;
  return () => {
    resolve ??= bindPool(source);
    return resolve();
  };
}

function bindPool(source: Source) {
  const pool = source.hostSsh?.pool;
  const readPool: ReviewPool | null = pool ? {
    get: id => pool.get(id),
    captureAdmission: () => pool.captureAdmission(),
    assertReplyIdentity: () => pool.assertReplyIdentity(),
    async captureTarget(id) {
      const host = pool.get(id);
      if (!host || host.getStatus() !== 'ready') denyDeviceRead();
      const [identity, configured] = await Promise.all([
        host.captureReadyHostKey(), pool.captureActionTarget(host.config),
      ]);
      return () => {
        if (pool.get(id) !== host || host.getStatus() !== 'ready') denyDeviceRead();
        identity.assertCurrent();
        configured();
      };
    },
  } : null;
  return () => source.hostSsh?.pool === pool ? readPool : null;
}

export function registerDeviceGitReview(options: ReviewAccess & {
  deps: Device;
  current(): boolean;
  registry: Pick<ReturnType<typeof createInvokeRegistry>, 'register'>;
  transport: PeerLinks;
}) {
  const { deps, registry } = options;
  const review = deviceReviewTransport(options.transport, options, () => reviewSource(deps, options.current),
    async ({ target, input, peer, signal, registerReplyCheck }) => {
      const pool = await target.prepare().catch(error => {
        target.check();
        if (target.sshId) return null;
        throw error;
      });
      if (target.sshId && !pool) return { ok: false, message: 'SSH workspace review is unavailable on the controlled device' };
      target.before();
      const handler = assembleDeviceGitReviewReads({
        profileDir: deps.profileDir,
        getWorktree: () => deps.worktree,
        bindReviewRoot: target.bindDirectory,
        isOwnerCurrent(stamp) {
          target.check();
          return stamp.dataOwnerId === target.owner.dataOwnerId && stamp.ownerGeneration === target.owner.ownerGeneration;
        },
      }, options, pool && target.sshId ? { pool, id: target.sshId } : undefined);
      return handler(input, { caller: 'local', controllerDeviceId: peer, signal, owner: target.owner,
        assertCallerAuthorized: target.check, registerReplyCheck });
    });
  registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, review.invoke);
  return review.transport;
}
