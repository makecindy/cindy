import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  isWorkspaceRegistrarActive,
  withWorkspaceMaintenanceLaunch,
  type WorkspaceMaintenanceCheck,
  type WorkspaceMaintenanceStartupCheck,
} from '../../desktop/src/main/workspace-migration/service.js';
import type { MaintenanceTarget } from './maintenance-restart.js';
import type {
  createMaintenanceEvidenceStore,
  LeftoverMaintenanceRecord,
  LeftoverReceiptState,
  MaintenanceColdStart,
  MaintenanceGeneration,
  MaintenanceMachine,
} from './maintenance-exit-proof.js';
import { launchObservedGeneration, watchObservedExit, type MaintenanceTreePlatform } from './maintenance-observer.js';
import { claimManagedLaunch, type LaunchContext, type LaunchIdentity } from './maintenance-launch-claim.js';
import { confirmMaintenanceGate } from './maintenance-release.js';

type Store = ReturnType<typeof createMaintenanceEvidenceStore>;
type Observation = Parameters<MaintenanceTreePlatform['arm']>[0];

export interface SuspendedMaintenanceChild {
  child: ChildProcess;
  tree: Omit<Awaited<ReturnType<MaintenanceTreePlatform['arm']>>, 'resume' | 'abandonSuspended'>;
}

export type BoundReceipt = { target: MaintenanceTarget; stamp: MaintenanceGeneration };

export type MaintenanceColdStartOwner = Pick<MaintenanceTarget['receipt'], 'profileIdentity' | 'ownerId'> & {
  readonly legacyProfileIdentity?: string;
};
type PersistedReceipt = Parameters<WorkspaceMaintenanceCheck>[0];

export interface ColdStartLeftoverReceipt {
  readonly id: string;
  readonly botId: string;
  readonly pid: number;
  readonly processIdentity: { readonly startedAtMs: number; readonly executablePath: string };
}

export type ColdStartLeftoverLookup =
  | { readonly state: 'active'; readonly receipt: ColdStartLeftoverReceipt }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown' };

export type LookupColdStartLeftover = (
  leftover: Pick<LeftoverMaintenanceRecord, 'receiptId' | 'botId'>,
  owner: MaintenanceColdStartOwner,
) => ColdStartLeftoverLookup;

function lookupOtherKind(
  lookup: LookupColdStartLeftover | undefined,
  owner: () => MaintenanceColdStartOwner,
  leftover: LeftoverMaintenanceRecord,
): ColdStartLeftoverLookup {
  if (!lookup) return { state: 'unknown' };
  try {
    return lookup({ receiptId: leftover.receiptId, botId: leftover.botId }, owner());
  } catch {
    return { state: 'unknown' };
  }
}

export function classifyLeftoverReceipt(
  receipts: ReadonlyArray<PersistedReceipt>,
  settled: ReadonlySet<string>,
  owner: () => MaintenanceColdStartOwner,
  hostExecutables: readonly string[],
  leftover: LeftoverMaintenanceRecord,
  lookupLeftover?: LookupColdStartLeftover,
): LeftoverReceiptState {
  let receipt: PersistedReceipt | ColdStartLeftoverReceipt | undefined = receipts.find(item => item.id === leftover.receiptId);
  if (!receipt) {
    if (settled.has(leftover.receiptId)) return { state: 'absent' };
    const other = lookupOtherKind(lookupLeftover, owner, leftover);
    if (other.state !== 'active') return other;
    receipt = other.receipt;
  }
  const identity = receipt.processIdentity;
  if (receipt.botId !== leftover.botId || !identity) return { state: 'unknown' };
  let resolved: MaintenanceColdStartOwner;
  try {
    resolved = owner();
  } catch {
    return { state: 'unknown' };
  }
  const registrar = { pid: receipt.pid, startedAtMs: identity.startedAtMs, executablePath: identity.executablePath };
  const profileIdentities = resolved.legacyProfileIdentity && resolved.legacyProfileIdentity !== resolved.profileIdentity
    ? [resolved.profileIdentity, resolved.legacyProfileIdentity]
    : [resolved.profileIdentity];
  const executables = [...new Set([identity.executablePath, ...hostExecutables])];
  return {
    state: 'live',
    targets: profileIdentities.flatMap(profileIdentity =>
      executables.map(executablePath => ({
        receipt: { profileIdentity, ownerId: resolved.ownerId, botId: receipt.botId, receiptId: receipt.id, registrar },
        host: { pid: leftover.stamp.pid, startedAtMs: leftover.stamp.startedAtMs, executablePath, instanceId: leftover.stamp.hostInstance },
        ownerGeneration: leftover.stamp.ownerGeneration,
      })),
    ),
  };
}

export function createMaintenanceSpawn(options: {
  store: Store;
  ownerRoot: string;
  hasExited: (host: LaunchIdentity) => Promise<boolean>;
  machine: MaintenanceMachine;
  prior: readonly BoundReceipt[];
  retained?: readonly MaintenanceGeneration[];
  armAtCreatorGate: (command: string, args: readonly string[], options: SpawnOptions, observation: Observation) => Promise<SuspendedMaintenanceChild>;
  ownerGeneration: (host: MaintenanceTarget['host']) => number;
  waitForEndpointRevocation: MaintenanceTreePlatform['verifyEndpointRevoked'];
  onObservedHost: (host: MaintenanceTarget['host'], observation: Observation) => void;
  onBound: (bound: BoundReceipt, observation: Observation, retirement: Promise<boolean>) => void;
  coldStart?: MaintenanceColdStart & {
    owner: () => MaintenanceColdStartOwner;
    hostExecutables: readonly string[];
    lookupLeftover?: LookupColdStartLeftover;
  };
}) {
  const { store, prior, machine } = options;
  async function launch(command: string, args: readonly string[], spawnOptions: SpawnOptions,
    timeoutMs: number, record: (host: LaunchIdentity) => Promise<void>) {
    let child: ChildProcess | undefined;
    const platform = {
      async arm(observation: Observation) {
        const suspended = await options.armAtCreatorGate(command, args, spawnOptions, observation);
        child = suspended.child;
        const { tree, child: parked } = suspended;
        const abandonSuspended = () => { if (parked.connected) parked.disconnect(); };
        if (!parked.connected || parked.pid !== tree.host.pid) {
          abandonSuspended();
          throw new Error('Missing private release channel for observed Host');
        }
        try {
          const resume = await confirmMaintenanceGate(parked, observation.observerId, timeoutMs);
          return { ...tree, abandonSuspended, resume };
        } catch (error) {
          abandonSuspended();
          throw error;
        }
      },
    };
    await withWorkspaceMaintenanceLaunch(options.ownerRoot, async (receipts, settled) => {
      for (const receipt of receipts) {
        const bound = prior.find(p => p.target.receipt.receiptId === receipt.id);
        if (!bound) {
          if (await isWorkspaceRegistrarActive(receipt))
            throw new Error('Missing maintenance handover for persisted receipt');
          continue;
        }
        assertRegistrar(bound, receipt);
        await store.requireRegistrar(bound.stamp, receipt.processToken);
      }
      if (!prior.length) {
        const coldStart = options.coldStart;
        await store.launchInitial(bind => launchObservedGeneration(platform, async (tree, observation) => {
          await record(tree.host);
          options.onObservedHost(tree.host, observation);
          const ownerGeneration = options.ownerGeneration(tree.host);
          const retirements: Promise<boolean>[] = [];
          const recovered = await bind(tree.host, ownerGeneration, observation.observerId, planned => {
            for (const binding of planned) {
              retirements.push(watchObservedExit(store, binding.target, machine, binding.stamp, observation, options.waitForEndpointRevocation));
            }
          });
          for (const [index, binding] of recovered.entries()) {
            options.onBound({ target: binding.target, stamp: binding.stamp }, observation, retirements[index]!);
          }
        }), coldStart && {
          prove: stamp => coldStart.prove(stamp),
          retired: receipts => coldStart.retired(receipts),
          recovered: receipts => coldStart.recovered(receipts),
          held: receipts => coldStart.held(receipts),
          machine,
          classify: leftover => classifyLeftoverReceipt(receipts, settled, coldStart.owner, coldStart.hostExecutables, leftover,
            coldStart.lookupLeftover),
        });
      } else {
        await store.launchSuccessors(prior, machine, bind => launchObservedGeneration(platform, async (tree, observation) => {
          await record(tree.host);
          options.onObservedHost(tree.host, observation);
          const ownerGeneration = options.ownerGeneration(tree.host);
          const successors = prior.map(original => ({ ...original.target, host: tree.host, ownerGeneration }));
          const retirements: Promise<boolean>[] = [];
          const stamps = await bind(tree.host, ownerGeneration, observation.observerId, planned => {
            for (const [index, stamp] of planned.entries()) {
              retirements.push(watchObservedExit(store, successors[index]!, machine, stamp, observation, options.waitForEndpointRevocation));
            }
          });
          for (const [index, stamp] of stamps.entries()) {
            options.onBound({ target: successors[index]!, stamp }, observation, retirements[index]!);
          }
        }), options.retained);
      }
    });
    if (!child) throw new Error('Missing maintenance child');
    return child;
  }
  return (command: string, args: readonly string[], spawnOptions: SpawnOptions, context: LaunchContext) =>
    claimManagedLaunch(context, options.hasExited, record => launch(command, args, spawnOptions, context.timeoutMs, record));
}

function assertRegistrar(bound: BoundReceipt, receipt: Parameters<WorkspaceMaintenanceCheck>[0]) {
  const original = bound.target.receipt;
  if (original.receiptId !== receipt.id || original.botId !== receipt.botId || original.registrar.pid !== receipt.pid
    || original.registrar.startedAtMs !== receipt.processIdentity?.startedAtMs
    || original.registrar.executablePath !== receipt.processIdentity?.executablePath)
    throw new Error('Wrong maintenance registrar');
}

export function createMaintenanceWriterCheck(
  store: Store, machine: MaintenanceMachine, resolve: (id: string) => BoundReceipt | undefined,
): WorkspaceMaintenanceStartupCheck {
  return async receipt => {
    const bound = resolve(receipt.id);
    if (!bound) throw new Error('Missing writer handover');
    assertRegistrar(bound, receipt);
    return (await store.verifyWriter(bound.stamp, bound.target, machine, receipt.processToken)) === 'hold'
      ? 'hold'
      : undefined;
  };
}
