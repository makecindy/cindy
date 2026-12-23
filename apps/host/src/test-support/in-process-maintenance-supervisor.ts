import type { SupervisedHostMaintenanceSession } from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import {
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  resolveMaintenanceReceiptKind,
  type MaintenanceReceiptKind,
} from '../agent/wave4/maintenanceReceiptKindsCore.js';
import type {
  createMaintenanceEvidenceStore,
  MaintenanceGeneration,
  MaintenanceMachine,
} from '../maintenance-exit-proof.js';
import type { BoundReceipt } from '../maintenance-launch.js';
import { registerObservedReceipt, type prepareTreeObservation } from '../maintenance-observer.js';
import type { MaintenanceTarget } from '../maintenance-restart.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';

export interface InProcessMaintenanceSupervisorOptions {
  readonly instanceId: string;
  readonly observerId: string;
  readonly evidenceDir: string;
  readonly machine: MaintenanceMachine;
  readonly registrarToken: string;
  readonly profileDir: string;
  readonly store: ReturnType<typeof createMaintenanceEvidenceStore>;
  readonly host?: MaintenanceTarget['host'];
  readonly observation?: ReturnType<typeof prepareTreeObservation>;
  readonly boundReceipts?: readonly BoundReceipt[];
  readonly receiptKinds?: readonly MaintenanceReceiptKind[];
  readonly hostControl?: () => { readonly baseUrl: string; readonly token: string };
  readonly beforePrepare?: (receiptId: string) => Promise<void> | void;
  readonly beforeCancelControl?: (receiptId: string, ticket: string) => Promise<void> | void;
  readonly beforeCommitControl?: (receiptId: string, ticket: string) => Promise<void> | void;
  readonly afterCommitControl?: (status: number, receiptId: string) => void;
}

function rejected(pathname: string, reason: string): Error {
  return createIpcError('PRECONDITION_FAILED', `Host maintenance supervisor rejected ${pathname}: ${reason}`);
}

export function createInProcessMaintenanceSupervisor(options: InProcessMaintenanceSupervisorOptions) {
  const kinds = options.receiptKinds ?? DEFAULT_MAINTENANCE_RECEIPT_KINDS;
  const registered = new Map<
    string,
    { readonly target: MaintenanceTarget; readonly stamp: MaintenanceGeneration; readonly kind: MaintenanceReceiptKind }
  >();
  const commits: string[] = [];
  const refusedCommits: string[] = [];
  const cancels: string[] = [];
  const tickets: string[] = [];
  let prepareCalls = 0;
  let prepared: { readonly receiptId: string; readonly ticket: string } | null = null;
  let commitFlight: Promise<unknown> = Promise.resolve();

  async function control(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const endpoint = options.hostControl?.();
    if (!endpoint) throw rejected('/control/maintenance-restart', 'host_unreachable');
    const response = await fetch(`${endpoint.baseUrl}/control/maintenance-restart`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        'x-cindy-host-instance': options.instanceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const session: SupervisedHostMaintenanceSession = {
    instanceId: options.instanceId,
    observerId: options.observerId,
    evidenceDir: options.evidenceDir,
    machine: options.machine,
    registrarToken: options.registrarToken,
    boundReceipts: options.boundReceipts ?? [],
    boundRegistrarTokens: {},
    store: options.store,
    async registerReceipt(input) {
      const kind = resolveMaintenanceReceiptKind(kinds, input.botId);
      if (!kind) throw rejected('/supervisor/register-receipt', 'unsupported_receipt_kind');
      const { host, observation } = options;
      if (!host || !observation?.live) throw rejected('/supervisor/register-receipt', 'host_not_active');
      const target: MaintenanceTarget = {
        host,
        ownerGeneration: input.ownerGeneration,
        receipt: {
          profileIdentity: input.profileIdentity,
          ownerId: input.ownerId,
          botId: input.botId,
          receiptId: input.receiptId,
          registrar: host,
        },
      };
      const stamp = await registerObservedReceipt(
        options.store,
        observation,
        target,
        options.machine,
        input.registrarToken,
      );
      registered.set(input.receiptId, { target, stamp, kind });
      return { target, stamp };
    },
    async discardReceipt(receiptId) {
      const entry = registered.get(receiptId);
      if (!entry) return false;
      const discarded = await options.store.discardUnpublished(entry.stamp, (id, botId) =>
        entry.kind.isAbsentSync({
          profileDir: options.profileDir,
          ownerId: entry.target.receipt.ownerId,
          receiptId: id,
          botId,
        }),
      );
      if (discarded) {
        registered.delete(receiptId);
        if (prepared?.receiptId === receiptId) prepared = null;
      }
      return discarded;
    },
    async prepareRestart(receiptId) {
      if (prepared) throw rejected('/supervisor/prepare-restart', 'restart_in_flight');
      if (!registered.has(receiptId)) throw rejected('/supervisor/prepare-restart', 'unknown_receipt');
      prepareCalls += 1;
      await options.beforePrepare?.(receiptId);
      const reply = await control({ action: 'prepare', receiptId });
      const ticket = reply.body.ticket;
      if (reply.status !== 200 || typeof ticket !== 'string' || !ticket) {
        throw rejected('/supervisor/prepare-restart', 'prepare_refused');
      }
      prepared = { receiptId, ticket };
      tickets.push(ticket);
      return { ticket };
    },
    async cancelRestart(receiptId, ticket) {
      if (prepared?.receiptId !== receiptId || prepared.ticket !== ticket) return;
      prepared = null;
      cancels.push(receiptId);
      await options.beforeCancelControl?.(receiptId, ticket);
      await control({ action: 'cancel', receiptId, ticket }).catch(() => undefined);
    },
    async commitRestart(receiptId, ticket) {
      if (prepared?.receiptId !== receiptId || prepared.ticket !== ticket) {
        throw rejected('/supervisor/commit-restart', 'restart_not_prepared');
      }
      prepared = null;
      const flight = (async () => {
        await options.beforeCommitControl?.(receiptId, ticket);
        const reply = await control({ action: 'commit', receiptId, ticket });
        options.afterCommitControl?.(reply.status, receiptId);
        if (reply.status === 202) commits.push(receiptId);
        else refusedCommits.push(receiptId);
      })();
      commitFlight = flight.catch(() => {
        refusedCommits.push(receiptId);
      });
    },
  };

  return {
    session,
    commits,
    refusedCommits,
    cancels,
    tickets,
    prepareCalls: () => prepareCalls,
    registeredReceiptIds: () => [...registered.keys()],
    registeredReceipt: (receiptId: string) => {
      const entry = registered.get(receiptId);
      return entry ? { target: entry.target, stamp: entry.stamp } : undefined;
    },
    preparedReceiptId: () => prepared?.receiptId ?? null,
    commitSettled: () => commitFlight,
  };
}
