import { randomUUID } from 'node:crypto';
import type { WorkspaceMaintenanceCheck } from '../../desktop/src/main/workspace-migration/service.js';
import { isOriginalBoot } from './maintenance-exit-proof.js';
import type { createMaintenanceEvidenceStore, MaintenanceGeneration, MaintenanceMachine } from './maintenance-exit-proof.js';
import type { MaintenanceTarget } from './maintenance-restart.js';

type Store = ReturnType<typeof createMaintenanceEvidenceStore>;
type Member = number;
export type TreeEvent =
  | { sequence: number; type: 'created'; member: Member; parent: Member }
  | { sequence: number; type: 'exited'; member: Member }
  | { sequence: number; type: 'sealed' };

export interface ArmedTree {
  readonly observerId: string;
  readonly rootMember: Member;
  readonly host: MaintenanceTarget['host'];
  resume(): void | Promise<void>;
  abandonSuspended(): void;
}

export function prepareTreeObservation() {
  const observerId = randomUUID();
  const members = new Set<Member>();
  const completion = Promise.withResolvers<boolean>();
  let sequence = 0;
  let lost = false;
  let sealed = false;
  let root: ArmedTree | undefined;

  function invalidate(): false {
    lost = true;
    completion.resolve(false);
    return false;
  }

  return {
    observerId,
    completion: completion.promise,
    bindSuspended(tree: ArmedTree) {
      if (lost || root || tree.observerId !== observerId || tree.rootMember !== 0) throw new Error('Unverified suspended Host');
      root = tree;
      members.add(tree.rootMember);
    },
    receive(event: TreeEvent) {
      if (lost || !root || sealed || event.sequence !== sequence + 1) return invalidate();
      sequence = event.sequence;
      switch (event.type) {
        case 'created':
          if (event.member !== sequence || !members.has(event.parent)) return invalidate();
          members.add(event.member);
          return true;
        case 'exited':
          return members.delete(event.member) || invalidate();
        case 'sealed':
          if (members.size !== 0) return invalidate();
          sealed = true;
          completion.resolve(true);
          return true;
      }
    },
    lost: invalidate,
    covers(target: MaintenanceTarget) {
      const actual = root?.host;
      return !lost && actual !== undefined && actual.pid === target.host.pid
        && actual.startedAtMs === target.host.startedAtMs && actual.instanceId === target.host.instanceId
        && actual.executablePath === target.host.executablePath;
    },
    get exited() { return sealed && !lost; },
    get live() { return !!root && !lost && members.has(root.rootMember); },
  };
}

type Observation = ReturnType<typeof prepareTreeObservation>;
export interface MaintenanceTreePlatform {
  arm(observation: Observation): Promise<ArmedTree>;
  verifyEndpointRevoked(target: MaintenanceTarget): Promise<boolean>;
}

export async function launchObservedGeneration<T>(
  platform: Pick<MaintenanceTreePlatform, 'arm'>,
  bind: (tree: ArmedTree, observation: Observation) => Promise<T>,
) {
  const observation = prepareTreeObservation();
  const tree = await platform.arm(observation);
  try {
    observation.bindSuspended(tree);
    const binding = await bind(tree, observation);
    if (!observation.live) throw new Error('Lost startup coverage');
    await tree.resume();
    return { binding, observation };
  } catch (error) {
    tree.abandonSuspended();
    throw error;
  }
}

export async function registerObservedReceipt(
  store: Store, observation: Observation, target: MaintenanceTarget, machine: MaintenanceMachine, registrarToken: string,
) {
  if (!observation.live || !observation.covers(target)) throw new Error('Host not under continuous observation');
  const stamp = await store.register(target, machine, observation.observerId, registrarToken);
  if (!observation.live || !observation.covers(target)) throw new Error('Lost registration coverage');
  return stamp;
}

export function createObservedRegistration(options: {
  store: Store; observation: Observation; machine: MaintenanceMachine;
  owner: Pick<MaintenanceTarget['receipt'], 'profileIdentity' | 'ownerId'>;
  currentHost: () => Pick<MaintenanceTarget, 'host' | 'ownerGeneration'>;
  assertCompatibleWriters: () => void;
  waitForEndpointRevocation: MaintenanceTreePlatform['verifyEndpointRevoked'];
  trackRetirement: (stamp: MaintenanceGeneration, retirement: Promise<boolean>) => void;
}): WorkspaceMaintenanceCheck {
  return async receipt => {
    options.assertCompatibleWriters();
    const current = options.currentHost();
    if (!receipt.processIdentity || receipt.pid !== current.host.pid
      || receipt.processIdentity.startedAtMs !== current.host.startedAtMs
      || receipt.processIdentity.executablePath !== current.host.executablePath) throw new Error('Unknown maintenance registrar');
    const target = {
      ...current,
      receipt: { ...options.owner, botId: receipt.botId, receiptId: receipt.id, registrar: current.host },
    };
    const stamp = await registerObservedReceipt(options.store, options.observation, target, options.machine, receipt.processToken);
    options.trackRetirement(stamp, watchObservedExit(options.store, target, options.machine, stamp,
      options.observation, options.waitForEndpointRevocation));
    options.assertCompatibleWriters();
  };
}

export function watchObservedExit(
  store: Store, target: MaintenanceTarget, machine: MaintenanceMachine, stamp: MaintenanceGeneration,
  observation: Observation, verifyEndpointRevoked: MaintenanceTreePlatform['verifyEndpointRevoked'],
) {
  return observation.completion.then(async complete => {
    if (!complete) return false;
    await publishObservedExit(store, target, machine, stamp, observation, { verifyEndpointRevoked });
    return true;
  }).catch(() => false);
}

export async function publishObservedExit(
  store: Store, target: MaintenanceTarget, machine: MaintenanceMachine, stamp: MaintenanceGeneration,
  observation: Observation, platform: Pick<MaintenanceTreePlatform, 'verifyEndpointRevoked'>,
) {
  const record = await store.load(target, machine);
  if (!isOriginalBoot(stamp, machine) || record.stamp.generation !== stamp.generation || !await platform.verifyEndpointRevoked(target)
      || observation.observerId !== stamp.observer || !observation.exited || !observation.covers(target)) throw new Error('Incomplete Host exit');
  await store.seal(stamp, 'observed');
}

export interface IndependentRecoveryEvidence {
  group(stamp: MaintenanceGeneration): Promise<{
    generation: string; constrainedFromBirth: boolean; sealedToNewMembers: boolean; members: number;
  } | null>;
  boot(stamp: MaintenanceGeneration): Promise<{
    generation: string; confirmedFullBoot: boolean; bothForceQuit: boolean; observationIrrecoverable: boolean;
  } | null>;
}

export async function independentMaintenanceExit(
  stamp: MaintenanceGeneration, machine: MaintenanceMachine, evidence: IndependentRecoveryEvidence,
): Promise<'sealed-group' | 'full-boot'> {
  const group = await evidence.group(stamp);
  if (group) {
    if (!isOriginalBoot(stamp, machine) || group.generation !== stamp.generation || !group.constrainedFromBirth || !group.sealedToNewMembers
      || group.members !== 0) throw new Error('Waiting for the verified process group');
    return 'sealed-group';
  }
  const boot = await evidence.boot(stamp);
  if (isOriginalBoot(stamp, machine) || !boot || boot.generation !== stamp.generation || !boot.bothForceQuit || !boot.observationIrrecoverable
    || !boot.confirmedFullBoot) throw new Error('Maintenance exit still unknown');
  return 'full-boot';
}

export function proveColdStartExit(machine: MaintenanceMachine, evidence: IndependentRecoveryEvidence) {
  return (stamp: MaintenanceGeneration) => independentMaintenanceExit(stamp, machine, evidence).catch(() => null);
}

export async function reconcileMaintenanceExit(
  store: Store, target: MaintenanceTarget, machine: MaintenanceMachine, evidence: IndependentRecoveryEvidence,
) {
  const record = await store.load(target, machine);
  if (record.exit !== 'pending') return record.stamp;
  const stamp = record.stamp;
  await store.seal(stamp, await independentMaintenanceExit(stamp, machine, evidence));
  return stamp;
}
