import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import {
  isValidStoredWindowsBootIdentity,
  isWindowsBootIdentityV2,
} from './localDb/schemaMigrationBootIdentity.js';
import { restartStableLocation } from './restartStableIdentityCore.js';
import { resolveVerifiedWindowsPhysicalPath } from './windowsPhysicalPathCore.js';

const HEX64 = /^[0-9a-f]{64}$/;
const POSIX_BOOT = /^(?:darwin|linux):(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isBootIdentity(value: unknown, platform = '', allowLegacyWindows = false): value is string {
  if (typeof value !== 'string') return false;
  if (platform === 'win32') {
    return allowLegacyWindows ? isValidStoredWindowsBootIdentity(value) : isWindowsBootIdentityV2(value);
  }
  if (platform) return POSIX_BOOT.test(value) && value.startsWith(platform + ':');
  return POSIX_BOOT.test(value) || (allowLegacyWindows ? isValidStoredWindowsBootIdentity(value) : isWindowsBootIdentityV2(value));
}

export type RecoveryWitness = Readonly<{
  boot: string;
  fingerprint: string;
  binding: string;
}>;

export type ManagedStartFailureKind = 'spawn-not-started' | 'exit-reboot' | 'exit-unadopted' | 'start-abandoned';

export class ManagedStartFailure extends Error {
  readonly kind: ManagedStartFailureKind;
  readonly exitCode?: number;

  constructor(kind: ManagedStartFailureKind, exitCode?: number, cause?: unknown) {
    super(
      kind === 'spawn-not-started'
        ? 'MANAGED_START_NOT_SPAWNED'
        : kind === 'exit-reboot'
          ? 'MANAGED_START_REBOOT_REQUIRED'
          : kind === 'exit-unadopted'
            ? 'MANAGED_START_EXITED_UNADOPTED'
            : 'MANAGED_START_ABANDONED',
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'ManagedStartFailure';
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

export function spawnNotStartedError(cause?: unknown): ManagedStartFailure {
  return new ManagedStartFailure('spawn-not-started', undefined, cause);
}

export function exitRebootError(exitCode = 75): ManagedStartFailure {
  return new ManagedStartFailure('exit-reboot', exitCode);
}

export function exitUnadoptedError(exitCode: number): ManagedStartFailure {
  return new ManagedStartFailure('exit-unadopted', exitCode);
}

export function startAbandonedError(): ManagedStartFailure {
  return new ManagedStartFailure('start-abandoned');
}

export function isManagedStartFailure(error: unknown): error is ManagedStartFailure {
  return error instanceof ManagedStartFailure;
}

export function managedCutoverExitCode(
  managedPhase: 'preflight' | 'start' | undefined,
  error: unknown,
): number | undefined {
  if ((managedPhase === 'preflight' || managedPhase === 'start') && error instanceof Error && 'code' in error && error.code === 'WRITER_RESTART_REQUIRED') {
    return 75;
  }
  return undefined;
}

export function profileWitnessScope(raw: string, platform: NodeJS.Platform = process.platform): string {
  const { canonical: directory, stat } = platform === 'win32'
    ? resolveVerifiedWindowsPhysicalPath({ lstatSync, realpathSync }, raw, { platform, kind: 'directory' })
    : { canonical: raw, stat: lstatSync(raw, { bigint: true }) };
  return createHash('sha256')
    .update(JSON.stringify([restartStableLocation(directory, stat), null]))
    .digest('hex');
}

export interface WitnessSnapshot {
  readonly scope: string;
  readonly machine: string;
  readonly boot: string;
  readonly fingerprint: string;
  readonly clean?: string | null;
}

export interface TransportIdentity {
  readonly id: string;
  readonly boot: string;
  readonly owner: string;
  readonly generation: number;
}

export interface StoredRecoveryCheckpoint extends TransportIdentity {
  readonly binding: string;
  readonly witnessBoot?: string;
  readonly followedBoot?: string;
  readonly fingerprint: string | null;
  readonly started: boolean;
  readonly recovery?: RecoveryWitness;
}

export function sameRecoveryWitness(a: RecoveryWitness | undefined, b: RecoveryWitness | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.boot === b.boot && a.fingerprint === b.fingerprint && a.binding === b.binding;
}

export function sameCheckpointRecord(stored: StoredRecoveryCheckpoint | null, expected: StoredRecoveryCheckpoint): boolean {
  if (!stored) return false;
  return stored.id === expected.id && stored.boot === expected.boot && stored.owner === expected.owner &&
    stored.generation === expected.generation && stored.binding === expected.binding &&
    stored.witnessBoot === expected.witnessBoot && stored.followedBoot === expected.followedBoot &&
    stored.fingerprint === expected.fingerprint && stored.started === expected.started && sameRecoveryWitness(stored.recovery, expected.recovery);
}

export function evaluateFirstStartRollback(input: {
  readonly failure: ManagedStartFailure;
  readonly platform: NodeJS.Platform;
  readonly adopted: boolean;
  readonly hostState: 'absent' | 'starting' | 'running' | 'stopped';
  readonly endpointPresent: boolean;
  readonly ledgerStage: string | undefined;
  readonly machine: string;
  readonly expectedScope: string;
  readonly expectedWitnessBoot: string;
  readonly expectedFingerprint: string | null;
  readonly witness: WitnessSnapshot | null;
  readonly linuxTargetSealed?: boolean;
}): 'retry' | 'reboot' | 'block' {
  if (input.adopted || input.hostState !== 'absent' || input.endpointPresent || input.ledgerStage !== 'OFFLINE') {
    return 'block';
  }
  const witnessIntact = () => {
    const witness = input.witness;
    return !!witness && !!input.expectedFingerprint && HEX64.test(input.expectedFingerprint) &&
      witness.scope === input.expectedScope && witness.machine === input.machine &&
      witness.boot === input.expectedWitnessBoot && witness.fingerprint === input.expectedFingerprint &&
      (input.platform !== 'win32' || witness.clean === null);
  };
  if (input.failure.kind === 'spawn-not-started') {
    if (input.platform === 'linux') return input.expectedFingerprint === null ? 'retry' : 'block';
    return witnessIntact() ? 'retry' : 'block';
  }
  if (input.failure.kind === 'exit-unadopted') {
    if (input.platform !== 'linux' || input.expectedFingerprint !== null || input.linuxTargetSealed !== false ||
      input.failure.exitCode === undefined || input.failure.exitCode === 0) {
      return 'block';
    }
    return 'retry';
  }
  if (input.failure.kind === 'start-abandoned') {
    if (input.platform === 'linux') return input.expectedFingerprint === null && input.linuxTargetSealed === false ? 'retry' : 'block';
    return witnessIntact() ? 'retry' : 'block';
  }
  if (input.failure.kind === 'exit-reboot') {
    if (input.failure.exitCode !== 75) return 'block';
    if (input.platform === 'linux') {
      return input.expectedFingerprint === null && input.linuxTargetSealed === false ? 'reboot' : 'block';
    }
    return witnessIntact() ? 'reboot' : 'block';
  }
  return 'block';
}

const isLedgerIdle = (ledgerStage: string | undefined) => ledgerStage === 'OFFLINE' || ledgerStage === 'PENDING';

export function evaluateAdoptedReboot(input: {
  readonly platform: NodeJS.Platform;
  readonly adopted: boolean;
  readonly hostState: 'absent' | 'starting' | 'running' | 'stopped';
  readonly ledgerStage: string | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly currentBoot: string;
  readonly machine: string;
  readonly expectedScope: string;
  readonly expectedBinding: string;
  readonly transport: TransportIdentity;
  readonly witness: WitnessSnapshot | null;
  readonly existingCheckpoint: StoredRecoveryCheckpoint | null;
}): { readonly allow: true; readonly recovery: RecoveryWitness } | { readonly allow: false } {
  if (input.platform === 'linux' || !input.adopted || input.hostState !== 'absent' ||
    !isLedgerIdle(input.ledgerStage) || input.exitCode !== 75 || input.signalCode !== null) {
    return { allow: false };
  }
  const witness = input.witness;
  if (!witness || witness.scope !== input.expectedScope || witness.machine !== input.machine ||
    !HEX64.test(witness.fingerprint) || !witness.boot.startsWith(input.platform + ':')) {
    return { allow: false };
  }
  if (input.platform === 'win32' && witness.clean !== null) return { allow: false };
  if (witness.boot === input.currentBoot) {
    return { allow: true, recovery: { boot: witness.boot, fingerprint: witness.fingerprint, binding: input.expectedBinding } };
  }
  const existing = input.existingCheckpoint;
  if ((input.platform === 'win32' || input.platform === 'darwin') && existing && existing.started === true && existing.recovery &&
    existing.id === input.transport.id && existing.boot === input.transport.boot &&
    existing.owner === input.transport.owner && existing.generation === input.transport.generation &&
    existing.recovery.boot === witness.boot && existing.recovery.fingerprint === witness.fingerprint &&
    existing.recovery.binding === input.expectedBinding) {
    return { allow: true, recovery: existing.recovery };
  }
  return { allow: false };
}

export type AdoptedRebootEndpointStatus = 'absent' | 'stale' | 'live' | 'incompatible';

export function verifyAdoptedRebootRoute(input: {
  readonly platform: NodeJS.Platform;
  readonly endpointStatus: AdoptedRebootEndpointStatus;
  readonly ledgerStage: string | undefined;
  readonly expectedScope: string;
  readonly expectedBinding: string;
  readonly transport: TransportIdentity;
  readonly witness: WitnessSnapshot | null;
  readonly checkpoint: StoredRecoveryCheckpoint | null;
}): boolean {
  if ((input.platform !== 'darwin' && input.platform !== 'win32') ||
    (input.endpointStatus !== 'absent' && input.endpointStatus !== 'stale') ||
    !isLedgerIdle(input.ledgerStage)) return false;
  const { checkpoint, witness, transport } = input;
  if (!checkpoint || checkpoint.started !== true || !checkpoint.recovery || !witness || !transport) return false;
  if (input.platform === 'win32' && witness.clean !== null) return false;
  if (typeof witness.fingerprint !== 'string' || !HEX64.test(witness.fingerprint) ||
    typeof witness.boot !== 'string' || !witness.boot.startsWith(input.platform + ':') ||
    witness.boot.length <= input.platform.length + 1) return false;
  if (typeof witness.machine !== 'string' || !witness.machine.trim()) return false;
  if (typeof input.expectedScope !== 'string' || !input.expectedScope.trim() || witness.scope !== input.expectedScope) return false;
  if (typeof input.expectedBinding !== 'string' || !input.expectedBinding.trim()) return false;
  if (typeof transport.id !== 'string' || !transport.id || typeof transport.boot !== 'string' || !transport.boot ||
    typeof transport.owner !== 'string' || !transport.owner.trim() ||
    !Number.isSafeInteger(transport.generation) || transport.generation < 0) return false;
  if (checkpoint.id !== transport.id || checkpoint.boot !== transport.boot ||
    checkpoint.owner !== transport.owner || checkpoint.generation !== transport.generation ||
    checkpoint.binding !== input.expectedBinding) return false;
  return checkpoint.recovery.boot === witness.boot && checkpoint.recovery.fingerprint === witness.fingerprint &&
    checkpoint.recovery.binding === input.expectedBinding;
}
