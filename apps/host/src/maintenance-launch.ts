import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  isWorkspaceRegistrarActive,
  withWorkspaceMaintenanceLaunch,
  type WorkspaceMaintenanceCheck,
} from '../../desktop/src/main/workspace-migration/service.js';
import type { MaintenanceTarget } from './maintenance-restart.js';
import type {
  createMaintenanceEvidenceStore,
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

export function createMaintenanceSpawn(options: {
  store: Store;
  ownerRoot: string;
  hasExited: (host: LaunchIdentity) => Promise<boolean>;
  machine: MaintenanceMachine;
  prior: readonly BoundReceipt[];
  armAtCreatorGate: (command: string, args: readonly string[], options: SpawnOptions, observation: Observation) => Promise<SuspendedMaintenanceChild>;
  ownerGeneration: (host: MaintenanceTarget['host']) => number;
  waitForEndpointRevocation: MaintenanceTreePlatform['verifyEndpointRevoked'];
  onObservedHost: (host: MaintenanceTarget['host'], observation: Observation) => void;
  onBound: (bound: BoundReceipt, observation: Observation, retirement: Promise<boolean>) => void;
  coldStart?: MaintenanceColdStart;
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
    await withWorkspaceMaintenanceLaunch(options.ownerRoot, async receipts => {
      for (const receipt of receipts) {
        const bound = prior.find(p => p.target.receipt.receiptId === receipt.id);
        if (!bound) {
          if (!options.coldStart || await isWorkspaceRegistrarActive(receipt))
            throw new Error('Missing maintenance handover for persisted receipt');
          continue;
        }
        assertRegistrar(bound, receipt);
        await store.requireRegistrar(bound.stamp, receipt.processToken);
      }
      if (!prior.length) {
        await store.launchInitial(() => launchObservedGeneration(platform, async (tree, obs) => {
          await record(tree.host);
          options.onObservedHost(tree.host, obs);
        }), options.coldStart);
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
        }));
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
): WorkspaceMaintenanceCheck {
  return async receipt => {
    const bound = resolve(receipt.id);
    if (!bound) throw new Error('Missing writer handover');
    assertRegistrar(bound, receipt);
    await store.requireWriter(bound.stamp, bound.target, machine, receipt.processToken);
  };
}
