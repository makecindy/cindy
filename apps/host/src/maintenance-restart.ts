import type { DesktopProcessIdentity } from '../../desktop/src/main/desktopProcessIdentity.js';

type ProcessIdentity = Readonly<DesktopProcessIdentity & { pid: number }>;
type HostIdentity = ProcessIdentity & { readonly instanceId: string };

export interface MaintenanceReceipt {
  readonly profileIdentity: string;
  readonly ownerId: string;
  readonly botId: string;
  readonly receiptId: string;
  readonly registrar: ProcessIdentity;
}

export interface MaintenanceTarget {
  readonly receipt: MaintenanceReceipt;
  readonly host: HostIdentity;
  readonly ownerGeneration: number;
}

type Phase = 'draining' | 'deferred' | 'stop-accepted' | 'tree-exited' | 'awaiting-writer'
  | 'reader-skipped' | 'startup-failed' | 'startup-cancelled' | 'writer-entered'
  | 'completed' | 'backup-retained' | 'failed' | 'cancelled';

type StopCheck = {
  phase: 'pending' | 'other';
  activity: 'drained' | 'busy' | 'unknown';
  admissionClosed: boolean;
  writableControl: boolean;
};

function sameProcess(a: ProcessIdentity, b: ProcessIdentity) {
  return a.pid === b.pid && a.startedAtMs === b.startedAtMs && a.executablePath === b.executablePath;
}

function sameHost(a: HostIdentity, b: HostIdentity) {
  return a.instanceId === b.instanceId && sameProcess(a, b);
}

function sameReceipt(a: MaintenanceReceipt, b: MaintenanceReceipt) {
  return a.receiptId === b.receiptId && a.profileIdentity === b.profileIdentity
    && a.ownerId === b.ownerId && a.botId === b.botId && sameProcess(a.registrar, b.registrar);
}

function sameTarget(a: MaintenanceTarget, b: MaintenanceTarget) {
  return sameReceipt(a.receipt, b.receipt) && sameHost(a.host, b.host) && a.ownerGeneration === b.ownerGeneration;
}

function validProcess(p: ProcessIdentity) {
  return Number.isSafeInteger(p.pid) && p.pid > 0 && Number.isFinite(p.startedAtMs) && p.startedAtMs > 0
    && p.executablePath.trim().length > 0;
}

export function isValidMaintenanceTarget(target: MaintenanceTarget) {
  const { receipt, host, ownerGeneration } = target;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receipt.receiptId)
    && Boolean(receipt.ownerId.trim() && receipt.botId.trim() && receipt.profileIdentity.trim() && host.instanceId.trim())
    && validProcess(receipt.registrar) && validProcess(host)
    && Number.isSafeInteger(ownerGeneration) && ownerGeneration >= 0;
}

function pin(target: MaintenanceTarget): MaintenanceTarget {
  return {
    receipt: { ...target.receipt, registrar: { ...target.receipt.registrar } },
    host: { ...target.host },
    ownerGeneration: target.ownerGeneration,
  };
}

function createAttempt(target: MaintenanceTarget) {
  let phase: Phase = 'draining';
  let successor: MaintenanceTarget | undefined;
  return {
    get phase() { return phase; },
    defer() {
      if (phase !== 'draining') return false;
      phase = 'deferred';
      return true;
    },
    acceptStop(current: MaintenanceTarget, check: StopCheck) {
      if (phase !== 'draining') return false;
      if (!sameTarget(target, current) || check.phase !== 'pending' || check.activity !== 'drained'
        || !check.admissionClosed || !check.writableControl) {
        phase = 'deferred';
        return false;
      }
      phase = 'stop-accepted';
      return true;
    },
    observeExit(current: MaintenanceTarget, observed: 'host-exited' | 'endpoint-revoked' | 'verified-tree-exit') {
      if (phase !== 'stop-accepted' || !sameTarget(target, current) || observed !== 'verified-tree-exit') return false;
      phase = 'tree-exited';
      return true;
    },
    bindLaunchedHost(next: MaintenanceTarget) {
      if (phase !== 'tree-exited' || !isValidMaintenanceTarget(next) || !sameReceipt(target.receipt, next.receipt)
        || target.host.instanceId === next.host.instanceId
        || (target.host.pid === next.host.pid && target.host.startedAtMs === next.host.startedAtMs)) return false;
      successor = pin(next);
      phase = 'awaiting-writer';
      return true;
    },
    observeRecovery(current: MaintenanceTarget, event: 'reader-skipped' | 'writer-entered' | 'failed' | 'cancelled') {
      if (phase !== 'awaiting-writer' || !successor || !sameTarget(successor, current)) return false;
      switch (event) {
        case 'reader-skipped':
        case 'writer-entered':
          phase = event;
          return true;
        case 'failed':
          phase = 'startup-failed';
          return true;
        case 'cancelled':
          phase = 'startup-cancelled';
          return true;
        default:
          return false;
      }
    },
    settle(current: MaintenanceTarget, result: 'completed' | 'backup-retained' | 'failed' | 'cancelled') {
      if (phase !== 'writer-entered' || !successor || !sameTarget(successor, current)) return false;
      phase = result;
      return true;
    },
  };
}

export function createMaintenanceRestartCoordinator() {
  let active: { target: MaintenanceTarget; attempt: ReturnType<typeof createAttempt> } | undefined;
  return {
    prepareOnClick(target: MaintenanceTarget, receiptPhase: 'pending' | 'other', exitedRegistrar?: ProcessIdentity) {
      if (!isValidMaintenanceTarget(target) || receiptPhase !== 'pending'
        || (!sameProcess(target.host, target.receipt.registrar) && (!exitedRegistrar || !sameProcess(target.receipt.registrar, exitedRegistrar)))) return undefined;
      if (active) {
        switch (active.attempt.phase) {
          case 'draining':
          case 'stop-accepted':
          case 'tree-exited':
          case 'awaiting-writer':
          case 'writer-entered':
            return sameTarget(active.target, target) ? active.attempt : undefined;
        }
      }
      const fixed = pin(target);
      const attempt = createAttempt(fixed);
      active = { target: fixed, attempt };
      return attempt;
    },
  };
}
