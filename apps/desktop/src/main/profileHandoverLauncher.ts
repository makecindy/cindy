import type { StartupDiagnostic } from './profileStartupDiagnostics.js';
import type { HostSwitchPostponeReason } from '../shared/windowSlashCommands.js';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lstatSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createSqliteExclusiveFileLock, isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import { stageExclusiveFileSync } from './utils/atomicWriteFile.js';
import {
  inspectCustomVersionHandoverState,
  prepareCustomVersionForHandoverWithRollback,
} from './profileHandoverCustomVersion.js';
import { recoveryFailure, recoveryStage, unavailableHost } from './profileHandoverRecovery.js';
import { isWindowsBootIdentityV2 } from './localDb/schemaMigrationBootIdentity.js';
import {
  evaluateAdoptedReboot, evaluateFirstStartRollback, exitRebootError, exitUnadoptedError, isBootIdentity, isManagedStartFailure, profileWitnessScope,
  sameCheckpointRecord, spawnNotStartedError, startAbandonedError, verifyAdoptedRebootRoute,
  type ManagedStartFailure, type RecoveryWitness,
} from './profileHandoverRecoveryCore.js';
import { AdmissionError, admissionDiagnosticCode, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import {
  authenticateCutoverClient, cutoverScope, probeIncompatibleHost, recordedCutoverScope, recordedFileIdentity, retirementFileIdentity, type CutoverEndpoint,
} from './host-cutover-launch.js';
import { restartStableLocation } from './restartStableIdentityCore.js';
import {
  cutoverReleaseMatches,
  parseCutoverReleaseIdentity,
  requestControlledHostStop,
  type ControlledHostStopResult,
  type CutoverReleaseIdentity,
  type CutoverReleaseMatchFailure,
} from './hostAttachConsistencyCore.js';
import { linuxCutoverPaths, linuxDesktopTarget, readLinuxCutover, type LinuxPaths } from './linuxCutoverBinding.js';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
} from './windowsPhysicalPathCore.js';
import { isWindowsUpdateRunning } from './windowsUpdateLock.js';
import { CREDENTIAL_KEY_FD, receiveCredentialKey, sendCredentialKey } from './managedCredentialKey.js';
import type { DesktopCredentialKey } from './desktopCredentialKey.js';
import { managedHostEnvironment } from './managedHostEnvironment.js';
import { isMacLoginSessionStale, readMacLoginSessionId } from './macLoginSessionCore.js';
import {
  checkNotCompleted, describeProfileCheck, formatProfileCheck, parseProfileCheck, MAX_PROFILE_ANSWER, type ProfileCheck,
} from './managedProfileCheckCore.js';
import { explainRefusedEntry } from './handoverFailureCore.js';

type Context = Readonly<{
  packaged: boolean;
  managed: boolean;
  platform: NodeJS.Platform;
  region: 'global' | 'cn';
  version: string;
  commit?: string;
  appData: string;
  source: string;
  boot: string;
  machine: string;
  windowsEnabled?: boolean;
}>;
type Owner = Readonly<{ dataOwnerId: string | null; generation: number }>;
type Target = Readonly<Context & { target: string; sourceScope: string; argument: '--handover-to-host' }>;
type Retirement = Readonly<{ id: string; boot: string; owner: string; generation: number }>;
type TransportSnapshot = {
  transport: Retirement & { scope: string; identity: string };
  reboot: null | { scope: string; machine: string; boot: string; fingerprint: string; clean?: string | null };
  cleanExit: boolean;
};
type Checkpoint = Readonly<Retirement & {
  binding: string;
  witnessBoot?: string;
  followedBoot?: string;
  fingerprint: string | null;
  started: boolean;
  recovery?: RecoveryWitness;
}>;
type Stage = 'binding' | 'lock' | 'retirement' | 'timeout' | 'exit' | 'witness' | 'checkpoint'
  | 'startup' | 'endpoint' | 'authentication';
export type ProfileHandoverResult =
  | { stage: Stage | 'disabled' | 'owner_required' | 'forwarded' | 'awaiting_system_reboot' }
  | { stage: 'authenticated'; profile: string; endpoint: Readonly<CutoverEndpoint> };

export interface ProfileHandoverPorts {
  current(): Context;
  owner(): Owner;
  holdsDesktopSingleton(): boolean;
  now(): number;
  lock(source: string): Promise<{ assertCurrent(): void; release(): void } | null>;
  forward(target: Target): Promise<void>;
  retire(target: Target, owner: Owner, deadline: AbortSignal): Promise<void>;
  waitForDesktopExit(target: Target, deadline: AbortSignal): Promise<void>;
  readMacReceipt(file: string): TransportSnapshot;
  preflight(target: Target, deadline: AbortSignal): Promise<{ code: string; receipt: string; fingerprint: string }>;
  load(source: string): Checkpoint | null;
  publishOutsideProfile(source: string, checkpoint: Checkpoint): Promise<void>;
  hostState(target: Target): 'absent' | 'starting' | 'running' | 'stopped';
  start(target: Target, deadline: AbortSignal): Promise<void>;
  waitForAdmission(target: Target, deadline: AbortSignal): Promise<Readonly<CutoverEndpoint>>;
}

type ResumePorts = Omit<ProfileHandoverPorts, 'owner' | 'holdsDesktopSingleton' | 'retire' | 'waitForDesktopExit'> & {
  exited: true;
};
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const hash = /^[0-9a-f]{64}$/;
const SWITCH_CHECK_LIMIT_MS = 45_000;
const GUIDANCE_CHECK_LIMIT_MS = 20_000;
const FIRST_READ_LIMIT_MS = 180_000;
const REOPEN_START_LIMIT_MS = 30_000;
const STALE_STOP_IDLE_WAIT_MS = 3_000;
const STALE_STOP_REQUEST_TIMEOUT_MS = 6_000;
const REOPEN_READY_LIMIT_MS = 120_000;
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error('HANDOVER_UNVERIFIED');
}

const physicalPathIo = { lstatSync, realpathSync };

function verifyPhysicalPath(targetPath: string, kind: 'file' | 'directory', platform: NodeJS.Platform = process.platform) {
  try {
    return resolveVerifiedWindowsPhysicalPath(physicalPathIo, targetPath, { kind, platform }).canonical;
  } catch {
    throw new Error('HANDOVER_UNVERIFIED');
  }
}

function assertSamePhysicalFile(left: string, right: string, platform: NodeJS.Platform = process.platform) {
  try {
    sameVerifiedWindowsPhysicalPath(physicalPathIo, left, right, { kind: 'file', platform });
  } catch {
    throw new Error('HANDOVER_UNVERIFIED');
  }
}

function verifiedSource(raw: string, expected: string, platform: NodeJS.Platform) {
  if (platform !== 'win32') {
    requireMatch(raw === expected);
    return raw;
  }
  try {
    return sameVerifiedWindowsPhysicalPath(physicalPathIo, raw, expected, { kind: 'directory', platform }).canonical;
  } catch {
    throw new Error('HANDOVER_UNVERIFIED');
  }
}

function physical(path: string, platform: NodeJS.Platform = process.platform) {
  return cutoverScope(verifyPhysicalPath(path, 'directory', platform));
}

function recorded(path: string, platform: NodeJS.Platform = process.platform) {
  return recordedCutoverScope(verifyPhysicalPath(path, 'directory', platform));
}

function receipt(ports: Pick<ProfileHandoverPorts, 'readMacReceipt'>, plan: Target, fingerprint?: string, witnessBoot?: string): Retirement {
  if (plan.platform === 'linux') {
    const row = readLinuxCutover(linuxCutoverPaths(plan.appData, plan.region));
    requireMatch(typeof row.generation === 'number');
    return { ...row, generation: row.generation };
  }
  const file = join(plan.source, 'handover-reboot.sqlite');
  const identity = retirementFileIdentity(file, 1n, plan.platform === 'win32');
  const { transport, reboot } = ports.readMacReceipt(file);
  requireMatch(retirementFileIdentity(file, 1n, plan.platform === 'win32') === identity &&
    transport.identity === recordedFileIdentity(file, 1n, plan.platform === 'win32') && transport.scope === recorded(plan.source) && /^[a-f0-9]{48}$/.test(transport.id));
  if (fingerprint !== undefined) {
    const stat = lstatSync(plan.source, { bigint: true });
    const scope = digest([restartStableLocation(plan.source, stat), null]);
    requireMatch(hash.test(fingerprint) && reboot && reboot.scope === scope && reboot.machine === plan.machine &&
      reboot.boot === (witnessBoot ?? transport.boot) && reboot.fingerprint === fingerprint);
  }
  return transport;
}

function readEndpoint(profile: string): CutoverEndpoint {
  const file = join(profile, 'host-endpoint.json');
  const stat = lstatSync(file, { bigint: true });
  requireMatch(stat.isFile() && stat.nlink === 1n && stat.size <= 16_384n);
  const current: unknown = JSON.parse(readFileSync(file, 'utf8'));
  requireMatch(current && typeof current === 'object' &&
    'pid' in current && typeof current.pid === 'number' && Number.isSafeInteger(current.pid) && current.pid > 0 &&
    'instanceId' in current && typeof current.instanceId === 'string' && /^[a-f0-9-]{36}$/.test(current.instanceId) &&
    'baseUrl' in current && typeof current.baseUrl === 'string' && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(current.baseUrl));
  const raw = current as Record<string, unknown>;
  requireMatch(
    (raw.version === undefined || (typeof raw.version === 'string' && raw.version.length <= 128)) &&
    (raw.commit === undefined || (typeof raw.commit === 'string' && raw.commit.length <= 128)) &&
    (raw.region === undefined || (typeof raw.region === 'string' && raw.region.length <= 32)) &&
    (raw.loginSession === undefined || (typeof raw.loginSession === 'string' && raw.loginSession.length <= 128)),
  );
  const endpoint: CutoverEndpoint = {
    pid: raw.pid as number,
    instanceId: raw.instanceId as string,
    baseUrl: raw.baseUrl as string,
    ...(raw.version !== undefined ? { version: raw.version as string } : {}),
    ...(raw.commit !== undefined ? { commit: raw.commit as string } : {}),
    ...(raw.region !== undefined ? { region: raw.region as string } : {}),
    ...(typeof raw.loginSession === 'string' && raw.loginSession ? { loginSession: raw.loginSession } : {}),
  };
  const url = new URL(endpoint.baseUrl);
  requireMatch(url.origin === endpoint.baseUrl && url.port && Number(url.port) > 0);
  return endpoint;
}

function sameEndpoint(a: CutoverEndpoint, b: CutoverEndpoint) {
  return a.pid === b.pid
    && a.instanceId === b.instanceId
    && a.baseUrl === b.baseUrl
    && a.version === b.version
    && a.commit === b.commit
    && a.region === b.region
    && a.loginSession === b.loginSession;
}

function endpointMatches(profile: string, expected: CutoverEndpoint) {
  requireMatch(sameEndpoint(readEndpoint(profile), expected));
}

function expectedReleaseFor(input: Pick<Installation, 'version' | 'region' | 'commit'>): CutoverReleaseIdentity | undefined {
  if (input.commit === undefined) return undefined;
  const parsed = parseCutoverReleaseIdentity({
    version: input.version,
    commit: input.commit,
    region: input.region,
  });
  if (!parsed) throw recoveryFailure('VERIFY');
  return parsed;
}

type HostEndpointProbe =
  | { status: 'absent' }
  | { status: 'stale'; endpoint: CutoverEndpoint }
  | { status: 'live'; endpoint: CutoverEndpoint }
  | { status: 'incompatible'; endpoint: CutoverEndpoint; reason: CutoverReleaseMatchFailure['reason'] };

function confirmStaleEndpoint(profile: string, endpoint: CutoverEndpoint): HostEndpointProbe {
  try {
    endpointMatches(profile, endpoint);
    return { status: 'stale', endpoint };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { status: 'absent' };
    throw error;
  }
}

async function probeHostEndpoint(profile: string, expectedRelease?: CutoverReleaseIdentity): Promise<HostEndpointProbe> {
  if (!present(join(profile, 'host-endpoint.json'))) return { status: 'absent' };
  let endpoint: CutoverEndpoint;
  try { endpoint = readEndpoint(profile); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
    throw recoveryFailure('ENDPOINT');
  }
  if (expectedRelease) {
    const match = cutoverReleaseMatches(parseCutoverReleaseIdentity(endpoint), expectedRelease);
    if (!match.ok) {
      try {
        await probeIncompatibleHost(profile, endpoint);
        endpointMatches(profile, endpoint);
        return { status: 'incompatible', endpoint, reason: match.reason };
      } catch (error) {
        if (recoveryStage(error) === 'OFFLINE') return confirmStaleEndpoint(profile, endpoint);
        throw error;
      }
    }
  }
  try {
    await authenticateCutoverClient(profile, endpoint, expectedRelease);
    endpointMatches(profile, endpoint);
    return { status: 'live', endpoint };
  } catch (error) {
    if (recoveryStage(error) === 'OFFLINE') return confirmStaleEndpoint(profile, endpoint);
    throw error;
  }
}

export function createProfileHandoverLauncher(ports: ProfileHandoverPorts | ResumePorts) {
  let pending: Promise<ProfileHandoverResult> | undefined;
  async function run(): Promise<ProfileHandoverResult> {
    let stage: Stage = 'binding';
    try {
      const initial = { ...ports.current() };
      const { packaged, managed, platform, version, region, source: rawSource, machine, boot } = initial;
      if (!packaged || !managed || (platform !== 'darwin' && platform !== 'linux' && !(platform === 'win32' && initial.windowsEnabled === true))) return { stage: 'disabled' };
      const currentPaths = () => linuxCutoverPaths(managedAppData(initial), region);
      const paths = currentPaths();
      const source = verifiedSource(rawSource, paths.source, platform);
      requireMatch(version.trim() && version === version.trim() &&
        hash.test(machine) && isBootIdentity(boot, platform));
      const target = platform === 'linux' ? paths.target : source;
      const sourceScope = physical(source);
      const plan: Target = Object.freeze({ ...initial, source, sourceScope, target, argument: '--handover-to-host' });
      let targetScope = lstatSync(target, { bigint: true, throwIfNoEntry: false }) && physical(target);
      const check = () => {
        const now = ports.current();
        requireMatch((Object.keys(initial) as (keyof Context)[]).every(key => now[key] === initial[key]) &&
          source === verifiedSource(rawSource, currentPaths().source, platform) &&
          sourceScope === physical(source) && (!targetScope || physical(target) === targetScope));
      };
      stage = 'lock';
      const lock = await ports.lock(source);
      if (!lock) {
        check();
        await ports.forward(plan);
        check();
        return { stage: 'forwarded' };
      }
      try {
        const guard = () => { lock.assertCurrent(); check(); };
        async function bounded<T>(action: (signal: AbortSignal) => Promise<T>, limit = 'exited' in ports ? 60_000 : 10_000) {
          guard();
          const start = ports.now();
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error()); }, limit);
          });
          try {
            const result = await Promise.race([action(controller.signal), timeout]);
            const elapsed = ports.now() - start;
            if (!(elapsed >= 0 && elapsed < limit)) controller.abort();
            controller.signal.throwIfAborted();
            guard();
            return result;
          } finally {
            clearTimeout(timer);
            if (controller.signal.aborted) stage = 'timeout';
          }
        }
        guard();
        stage = 'checkpoint';
        const binding = () => digest([platform, region, machine, recorded(source), targetScope && recorded(target)]);
        const publish = async (next: Checkpoint) => {
          guard();
          await ports.publishOutsideProfile(source, Object.freeze(next));
          guard();
          const stored = ports.load(source);
          requireMatch(sameCheckpointRecord(stored, next));
        };
        const saved = ports.load(source);
        if (saved === null) {
          stage = 'retirement';
          const before = ports.hostState(plan);
          requireMatch(!isHostProfileAdopted(source) && (before === 'absent' || (before === 'starting' && 'exited' in ports)));
          let original: Retirement | undefined;
          if (!('exited' in ports)) {
            const owner = Object.freeze({ ...ports.owner() });
            if (!owner.dataOwnerId?.trim()) return { stage: 'owner_required' };
            requireMatch(Number.isSafeInteger(owner.generation) && ports.holdsDesktopSingleton());
            const existing = platform === 'linux' ? paths.receipt : join(source, 'handover-reboot.sqlite');
            requireMatch(!lstatSync(existing, { bigint: true, throwIfNoEntry: false }));
            await bounded(signal => ports.retire(plan, owner, signal));
            const after = ports.owner();
            requireMatch(ports.holdsDesktopSingleton() && after.dataOwnerId === owner.dataOwnerId &&
              after.generation === owner.generation);
            targetScope ??= physical(target);
            const row = receipt(ports, plan);
            original = row;
            requireMatch(row.owner === owner.dataOwnerId && row.generation === owner.generation && row.boot === boot);
            stage = 'exit';
            await bounded(signal => ports.waitForDesktopExit(plan, signal));
            requireMatch(!ports.holdsDesktopSingleton());
          }
          const { id, owner: account, generation, boot: closed } = receipt(ports, plan);
          requireMatch(account.trim() && Number.isSafeInteger(generation) && generation >= 0 && closed.startsWith(platform + ':'));
          if (original) requireMatch(original.id === id && original.owner === account && original.generation === generation && closed === boot);
          let witnessBoot = closed;
          let fingerprint: string | null = null;
          if (platform !== 'linux') {
            stage = 'witness';
            const previous = 'exited' in ports && ports.readMacReceipt(join(source, 'handover-reboot.sqlite')).reboot;
            if (previous && (platform !== 'win32' || isWindowsBootIdentityV2(previous.boot))) {
              witnessBoot = previous.boot;
              fingerprint = previous.fingerprint;
            } else {
              witnessBoot = boot;
              const result = await bounded(signal => ports.preflight(plan, signal), FIRST_READ_LIMIT_MS);
              requireMatch(result.code === 'WRITER_RESTART_REQUIRED' && result.receipt === id && hash.test(result.fingerprint));
              fingerprint = result.fingerprint;
            }
          }
          const verify = () => {
            const row = receipt(ports, plan, fingerprint ?? undefined, witnessBoot);
            requireMatch(row.id === id && row.owner === account && row.generation === generation && row.boot === closed);
          };
          verify();
          stage = 'checkpoint';
          await publish({ id, owner: account, generation, boot: closed, witnessBoot, binding: binding(), fingerprint, started: false });
          verify();
          if (witnessBoot === boot) return { stage: 'awaiting_system_reboot' };
        }
        const stored = saved ?? ports.load(source);
        requireMatch(stored);
        let checkpoint: Readonly<Checkpoint> = Object.freeze({ ...stored });
        requireMatch(targetScope && checkpoint.binding === binding() && typeof checkpoint.started === 'boolean' &&
          (platform !== 'linux' ? typeof checkpoint.fingerprint === 'string' && hash.test(checkpoint.fingerprint)
            : checkpoint.fingerprint === null));
        const verify = (withWitness: boolean) => {
          guard();
          const row = receipt(ports, plan, withWitness ? checkpoint.fingerprint ?? undefined : undefined, checkpoint.witnessBoot);
          requireMatch(row.id === checkpoint.id && row.boot === checkpoint.boot && row.owner === checkpoint.owner &&
            row.generation === checkpoint.generation && row.owner && Number.isSafeInteger(row.generation));
        };
        if (
          platform === 'win32' &&
          !isWindowsBootIdentityV2(checkpoint.witnessBoot ?? checkpoint.boot) &&
          !checkpoint.started &&
          ports.hostState(plan) === 'absent'
        ) {
          stage = 'witness';
          verify(false);
          const existingWitness = ports.readMacReceipt(join(source, 'handover-reboot.sqlite')).reboot;
          const alreadyUpgraded = existingWitness !== null &&
            isWindowsBootIdentityV2(existingWitness.boot) &&
            existingWitness.machine === machine &&
            existingWitness.scope === profileWitnessScope(source, 'win32') &&
            hash.test(existingWitness.fingerprint) &&
            (existingWitness.clean ?? null) === null;
          let nextWitnessBoot: string;
          let nextFingerprint: string;
          if (alreadyUpgraded) {
            nextWitnessBoot = existingWitness.boot;
            nextFingerprint = existingWitness.fingerprint;
          } else {
            verify(true);
            const result = await bounded(signal => ports.preflight(plan, signal));
            requireMatch(result.code === 'WRITER_RESTART_REQUIRED' && result.receipt === checkpoint.id && hash.test(result.fingerprint));
            nextWitnessBoot = boot;
            nextFingerprint = result.fingerprint;
          }
          const upgraded: Checkpoint = {
            ...checkpoint,
            witnessBoot: nextWitnessBoot,
            fingerprint: nextFingerprint,
            started: false,
          };
          const reverify = () => {
            guard();
            const row = receipt(ports, plan, nextFingerprint, nextWitnessBoot);
            requireMatch(row.id === checkpoint.id && row.owner === checkpoint.owner && row.generation === checkpoint.generation && row.boot === checkpoint.boot);
          };
          reverify();
          stage = 'checkpoint';
          await publish(upgraded);
          reverify();
          checkpoint = Object.freeze(upgraded);
        }
        const rollbackFor = (failure: ManagedStartFailure, expected = checkpoint) => evaluateFirstStartRollback({
          failure,
          platform,
          adopted: isHostProfileAdopted(target),
          hostState: ports.hostState(plan),
          endpointPresent: present(join(target, 'host-endpoint.json')),
          ledgerStage: recoveryStage(unavailableHost(target)),
          machine,
          expectedScope: platform === 'linux' ? '' : profileWitnessScope(source, platform),
          expectedWitnessBoot: expected.witnessBoot ?? expected.boot,
          expectedFingerprint: expected.fingerprint,
          witness: platform === 'linux' ? null : ports.readMacReceipt(join(source, 'handover-reboot.sqlite')).reboot,
          linuxTargetSealed: platform === 'linux' ? present(join(paths.receipt, 'registry', 'sealed')) : undefined,
        });
        const followNewRecord = async () => {
          const record = platform === 'linux' ? null : ports.readMacReceipt(join(source, 'handover-reboot.sqlite')).reboot;
          if (!record || record.boot === (checkpoint.witnessBoot ?? checkpoint.boot) ||
              (platform === 'win32' && !isWindowsBootIdentityV2(record.boot))) return false;
          const next = Object.freeze({ ...checkpoint, witnessBoot: record.boot, followedBoot: boot, fingerprint: record.fingerprint, started: false });
          if (rollbackFor(startAbandonedError(), next) !== 'retry') return false;
          verify(false);
          checkpoint = next;
          verify(true);
          await publish(next);
          verify(true);
          return true;
        };
        await followNewRecord();
        if (boot === (checkpoint.witnessBoot ?? checkpoint.boot) || boot === checkpoint.followedBoot) {
          requireMatch(!checkpoint.started && ports.hostState(plan) === 'absent');
          verify(true);
          return { stage: 'awaiting_system_reboot' };
        }
        stage = 'startup';
        const state = ports.hostState(plan);
        verify(state === 'absent');
        let admitted: Readonly<CutoverEndpoint> | undefined;
        if (state !== 'absent') {
          requireMatch(state === 'running' || state === 'starting');
          stage = 'endpoint';
          admitted = await bounded(signal => ports.waitForAdmission(plan, signal).catch(ignoreAbandonedStart), FIRST_READ_LIMIT_MS);
        }
        if (!admitted) {
          if (await followNewRecord()) return { stage: 'awaiting_system_reboot' };
          stage = 'startup';
          requireMatch(!isHostProfileAdopted(target));
          if (checkpoint.started) requireMatch(rollbackFor(startAbandonedError()) === 'retry');
          await publish({ ...checkpoint, started: true });
          verify(true);
          requireMatch(ports.hostState(plan) === 'absent');
          try {
            await bounded(signal => ports.start(plan, signal));
            stage = 'endpoint';
            admitted = await bounded(signal => ports.waitForAdmission(plan, signal), FIRST_READ_LIMIT_MS);
          } catch (error) {
            if (isManagedStartFailure(error)) {
              guard();
              if (error.kind === 'exit-reboot') await followNewRecord();
              const endpointFile = join(target, 'host-endpoint.json');
              const rollback = rollbackFor(error);
              if (rollback !== 'block') {
                verify(true);
                await publish({ ...checkpoint, started: false });
                verify(true);
                requireMatch(ports.hostState(plan) === 'absent' && !present(endpointFile) && !isHostProfileAdopted(target) &&
                  (platform !== 'linux' || !present(join(paths.receipt, 'registry', 'sealed'))));
                return { stage: rollback === 'reboot' ? 'awaiting_system_reboot' : 'endpoint' };
              }
              stage = 'startup';
              if (error.kind === 'exit-reboot' && platform !== 'linux') {
                const snap = ports.readMacReceipt(join(source, 'handover-reboot.sqlite'));
                const expectedBinding = binding();
                const decision = evaluateAdoptedReboot({
                  platform,
                  adopted: isHostProfileAdopted(target),
                  hostState: ports.hostState(plan),
                  ledgerStage: recoveryStage(unavailableHost(target)),
                  exitCode: error.exitCode ?? null,
                  signalCode: null,
                  currentBoot: boot,
                  machine,
                  expectedScope: profileWitnessScope(source, platform),
                  expectedBinding,
                  transport: snap.transport,
                  witness: snap.reboot,
                  existingCheckpoint: checkpoint,
                });
                if (decision.allow) {
                  verify(false);
                  const next = Object.freeze({ ...checkpoint, started: true, recovery: decision.recovery });
                  await publish(next);
                  verify(false);
                  const rechecked = ports.readMacReceipt(join(source, 'handover-reboot.sqlite'));
                  requireMatch(rechecked.reboot && rechecked.reboot.boot === decision.recovery.boot &&
                    rechecked.reboot.fingerprint === decision.recovery.fingerprint &&
                    (platform !== 'win32' || rechecked.reboot.clean === null) &&
                    ports.hostState(plan) === 'absent' && !present(endpointFile) && isHostProfileAdopted(target));
                  return { stage: 'awaiting_system_reboot' };
                }
              }
            }
            throw error;
          }
        }
        const endpoint = Object.freeze({ ...admitted });
        const ready = () => {
          verify(false);
          requireMatch(ports.hostState(plan) === 'running' && isHostProfileAdopted(target));
          if (platform === 'linux') requireMatch(linuxDesktopTarget(paths, source) === target);
          endpointMatches(target, endpoint);
        };
        ready();
        stage = 'authentication';
        const grant = await authenticateCutoverClient(target, endpoint);
        ready();
        requireMatch(grant.scope === targetScope);
        return { stage: 'authenticated', profile: target, endpoint };
      } finally { lock.release(); }
    } catch (error) { return { stage: recoveryStage(error) === 'BUSY' ? 'timeout' : stage }; }
  }
  return () => pending ??= Promise.resolve().then(run).finally(() => { pending = undefined; });
}

const HANDOVER_RECEIPT_BUSY_TIMEOUT_MS = 2_000;
const readClose = 'SELECT id,boot,scope,identity,owner,generation FROM transport_close LIMIT 2';
const readTable = "SELECT name FROM sqlite_master WHERE type='table' AND name=?";
const readWindows = 'SELECT * FROM windows_reboot WHERE id=1';
const readMac = 'SELECT * FROM reboot WHERE id=1';
const readMacExit = 'SELECT 1 FROM clean_exit WHERE id=1 AND boot=? AND receipt=?';

export function readManagedReceipt(raw: string, windows: boolean): TransportSnapshot {
  const file = windows ? verifyPhysicalPath(raw, 'file', 'win32') : raw;
  const key = retirementFileIdentity(file, 1n, windows);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: HANDOVER_RECEIPT_BUSY_TIMEOUT_MS });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    const rows = db.prepare(readClose).all();
    const transport = rows[0];
    requireMatch(rows.length === 1 && transport.identity === recordedFileIdentity(file, 1n, windows) && transport.scope === recorded(dirname(file)) &&
      typeof transport.owner === 'string' && transport.owner.trim() && Number.isSafeInteger(transport.generation) &&
      Number(transport.generation) >= 0 && typeof transport.id === 'string' && /^[a-f0-9]{48}$/.test(transport.id) &&
      typeof transport.boot === 'string' &&
      (windows ? isBootIdentity(transport.boot, 'win32', true) : transport.boot.startsWith('darwin:')));
    const reboot = db.prepare(readTable).get(windows ? 'windows_reboot' : 'reboot')
      ? db.prepare(windows ? readWindows : readMac).get() ?? null : null;
    if (reboot) {
      requireMatch(isBootIdentity(reboot.boot, windows ? 'win32' : 'darwin', true) &&
        typeof reboot.fingerprint === 'string' && hash.test(reboot.fingerprint) && typeof reboot.machine === 'string' &&
        typeof reboot.scope === 'string' && (!windows ||
          (reboot.receipt === createHash('sha256').update(JSON.stringify(transport)).digest('hex') &&
            (reboot.clean === null || typeof reboot.clean === 'string'))));
    }
    const cleanExit = !!reboot && (windows ? reboot.clean !== null
      : !!db.prepare(readTable).get('clean_exit') && !!db.prepare(readMacExit).get(reboot.boot, transport.id));
    requireMatch(key === retirementFileIdentity(file, 1n, windows) &&
      (!windows || file === verifyPhysicalPath(raw, 'file', 'win32')));
    return { transport, reboot, cleanExit } as TransportSnapshot;
  } catch (error) {
    if (isSqliteLockContention(error)) throw recoveryFailure('BUSY');
    throw error;
  } finally { db?.close(); }
}

type Installation = Pick<Context, 'platform' | 'version' | 'commit' | 'source' | 'appData' | 'region'>;
type Phase = 'coordinate' | 'preflight' | 'start' | 'check';
function locations(input: Installation) {
  const { platform, version, region, source: rawSource } = input;
  const paths = linuxCutoverPaths(managedAppData(input), region);
  const source = verifiedSource(rawSource, paths.source, platform);
  requireMatch(['darwin', 'linux', 'win32'].includes(platform) && version && version.trim() === version);
  const linux = platform === 'linux';
  return { paths, source, target: linux ? paths.target : source,
    file: linux ? paths.receipt : join(source, 'handover-reboot.sqlite') };
}

const present = (path: string) => !!lstatSync(path, { bigint: true, throwIfNoEntry: false });
export function managedBinding(input: Installation) {
  const { target, paths, file } = locations(input);
  const row = input.platform === 'linux' ? readLinuxCutover(paths) : readManagedReceipt(file, input.platform === 'win32').transport;
  return digest([input.platform, input.version, input.region, recorded(input.source, input.platform), recorded(target), row.id, row.boot, row.owner, row.generation]);
}

function phaseBinding(input: Installation, phase: Phase) {
  return phase === 'check'
    ? digest(['check', input.platform, input.version, input.region, physical(input.source, input.platform), physical(locations(input).target)])
    : managedBinding(input);
}

function verifyLinuxTarget(paths: LinuxPaths, allowPending: boolean): 'sealed' | 'pending' {
  try {
    requireMatch(linuxDesktopTarget(paths, paths.source) === paths.target);
    return 'sealed';
  } catch (error) {
    if (!allowPending || !(error instanceof AdmissionError) || error.code !== 'WRITER_RESTART_REQUIRED' ||
        present(join(paths.target, 'host-endpoint.json')) || recoveryStage(unavailableHost(paths.target)) !== 'PENDING') throw error;
    return 'pending';
  }
}

export async function managedRoute(
  input: Installation,
  result?: string,
  diagnostic?: StartupDiagnostic,
  readLoginSession: () => Promise<string | null> = readMacLoginSessionId,
) {
  staleMacLoginSession = false;
  const { paths, source, target, file } = locations(input);
  if (result && result !== 'CLIENT') {
    if (result === 'REBOOT') {
      const checkpoint = loadCheckpoint(input);
      if (isHostProfileAdopted(target, diagnostic)) {
        requireMatch(input.platform !== 'linux');
        const expectedRelease = expectedReleaseFor(input);
        const probe = await probeHostEndpoint(target, expectedRelease);
        const { transport, reboot } = readManagedReceipt(file, input.platform === 'win32');
        requireMatch(reboot && verifyAdoptedRebootRoute({
          platform: input.platform,
          endpointStatus: probe.status,
          ledgerStage: recoveryStage(unavailableHost(target)),
          expectedScope: profileWitnessScope(target, input.platform),
          expectedBinding: digest([input.platform, input.region, reboot.machine, recorded(input.source, input.platform), recorded(target)]),
          transport,
          witness: reboot,
          checkpoint,
        }));
        if (probe.status === 'absent') requireMatch(!present(join(target, 'host-endpoint.json')));
        else if (probe.status === 'stale') confirmStaleEndpoint(target, probe.endpoint);
        else requireMatch(false);
        throw recoveryFailure('REBOOT');
      }
      requireMatch(checkpoint && !checkpoint.started);
      if (input.platform === 'linux') {
        const row = readLinuxCutover(paths);
        requireMatch(checkpoint.id === row.id && checkpoint.boot === row.boot && checkpoint.fingerprint === null);
      } else {
        const { transport, reboot } = readManagedReceipt(file, input.platform === 'win32');
        requireMatch(reboot && (input.platform !== 'win32' || reboot.clean === null) &&
          checkpoint.id === transport.id && checkpoint.boot === transport.boot &&
          checkpoint.fingerprint === reboot.fingerprint && checkpoint.witnessBoot === reboot.boot &&
          checkpoint.binding === digest([input.platform, input.region, reboot.machine, recorded(input.source, input.platform), recorded(target)]));
      }
      throw recoveryFailure('REBOOT');
    }
    if (result === 'OFFLINE') throw recoveryFailure('OFFLINE');
    if (result === 'BUSY') throw recoveryFailure('BUSY');
    throw recoveryFailure('VERIFY');
  }
  if (isHostProfileAdopted(target, diagnostic)) {
    if (input.platform === 'linux' && verifyLinuxTarget(paths, !result) === 'pending') return 'coordinate';
    const probe = await probeHostEndpoint(target, expectedReleaseFor(input));
    if (probe.status === 'live') {
      if (input.platform === 'darwin' && probe.endpoint.loginSession) {
        const currentSession = await readLoginSession().catch(() => null);
        if (isMacLoginSessionStale(probe.endpoint.loginSession, currentSession)) {
          if (!result) return 'coordinate';
          staleMacLoginSession = true;
        }
      }
      return 'attach';
    }
    if (probe.status === 'incompatible') {
      if (result) throw recoveryFailure('BUSY');
      return 'coordinate';
    }
    if (result) throw recoveryFailure('OFFLINE');
    return 'coordinate';
  }
  if (result) throw recoveryFailure('VERIFY');
  if (!present(file)) {
    const customVersion = inspectCustomVersionHandoverState(source, input.platform);
    if (customVersion === 'defer' || customVersion === 'refuse') return 'legacy';
    return 'retire';
  }
  return 'coordinate';
}

function bundle(resources: string, input: Installation) {
  const canonicalResources = verifyPhysicalPath(resources, 'directory', input.platform);
  const root = join(canonicalResources, 'cindy-host');
  const node = join(root, 'bin', input.platform === 'win32' ? 'node.exe' : 'node');
  const main = join(root, 'bin', 'host.mjs');
  const desktop = join(dirname(canonicalResources), input.platform === 'darwin' ? 'MacOS/Cindy' : input.platform === 'win32' ? 'Cindy.exe' : 'Cindy');
  const manifest = join(root, 'release.json');
  const verifiedManifest = verifyPhysicalPath(manifest, 'file', input.platform);
  const verifiedNode = verifyPhysicalPath(node, 'file', input.platform);
  const verifiedMain = verifyPhysicalPath(main, 'file', input.platform);
  const verifiedDesktop = verifyPhysicalPath(desktop, 'file', input.platform);
  const release = JSON.parse(readFileSync(verifiedManifest, 'utf8'));
  requireMatch(release.version === input.version && release.platform === input.platform && release.arch === process.arch &&
    release.region === input.region && !release.environment);
  return { node: verifiedNode, main: verifiedMain, desktop: verifiedDesktop };
}

async function started(child: ReturnType<typeof hostChild>, key: Buffer | undefined) {
  await once(child, 'spawn');
  if (!key) return;
  const channel = child.stdio[CREDENTIAL_KEY_FD];
  requireMatch(channel && 'write' in channel);
  await sendCredentialKey(channel, key);
}

function hostChild(input: Installation, resources: string, phase: Phase, binding: string) {
  const { node, main } = bundle(resources, input);
  requireMatch(binding === phaseBinding(input, phase));
  const mac = input.platform === 'darwin';
  const checking = phase === 'check';
  const useSystemCa = process.env.NODE_USE_SYSTEM_CA !== '0';
  const env = { ...managedHostEnvironment(input.platform), ...(useSystemCa ? {} : { NODE_USE_SYSTEM_CA: '0' }),
    CINDY_HOST_REGION: input.region, CINDY_HOST_APP_DATA_DIR: input.appData,
    CINDY_HOST_DATA_DIR: locations(input).target, CINDY_HOST_PORT: '0', CINDY_MANAGED_HANDOVER: '1' };
  const args = [...(useSystemCa ? ['--use-system-ca'] : []), ...(mac ? ['--disable-sigusr1'] : []),
    main, 'serve', '--handover-to-host', '--managed-handover=' + phase, '--profile-binding=' + binding];
  if (phase === 'coordinate') args.push('--retiring-pid=' + process.pid);
  return spawn(node, args, { detached: !checking, windowsHide: true, env,
    stdio: checking ? ['ignore', 'pipe', 'ignore']
      : mac && phase !== 'preflight' ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore' });
}

async function runProfileCheck(input: Installation, resources: string, limitMs: number): Promise<ProfileCheck> {
  let child: ReturnType<typeof hostChild>;
  try { child = hostChild(input, resources, 'check', phaseBinding(input, 'check')); }
  catch (error) { return checkNotCompleted('start', error); }
  const stop = () => { child.kill('SIGKILL'); };
  process.once('exit', stop);
  const limit = AbortSignal.timeout(limitMs);
  let output = '';
  child.stdout?.setEncoding('utf8').on('data', (text: string) => { output = (output + text).slice(-2 * MAX_PROFILE_ANSWER); });
  try {
    const [code] = await once(child, 'close', { signal: limit });
    return (code === 0 ? parseProfileCheck(output) : undefined) ?? checkNotCompleted('answer');
  } catch (error) {
    return checkNotCompleted(limit.aborted ? 'timeout' : 'start', error);
  } finally {
    process.off('exit', stop);
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) stop();
  }
}

let retirement: {
  input: Installation; resources: string; scope: string; owner?: Owner; check: () => void;
  credential?: DesktopCredentialKey; key?: Buffer; keyRefused?: boolean; checking?: Promise<ProfileCheck>;
} | undefined;
let postponed: HostSwitchPostponeReason | false = false;
let staleMacLoginSession = false;
export function hasManagedRetirement() { return !!retirement; }
export function managedSwitchPostponed() { return postponed !== false; }
export function managedSwitchPostponedReason(): HostSwitchPostponeReason | undefined {
  return postponed === false ? undefined : postponed;
}
export function hasStaleMacLoginSessionNotice() { return staleMacLoginSession; }
export function consumeStaleMacLoginSessionNotice() {
  const pending = staleMacLoginSession;
  staleMacLoginSession = false;
  return pending;
}
export function postponeManagedSwitch(reason: HostSwitchPostponeReason = 'check') {
  postponed = reason;
  retirement = undefined;
}
export async function checkManagedRetirement(limitMs = SWITCH_CHECK_LIMIT_MS): Promise<ProfileCheck | undefined> {
  const current = retirement;
  if (!current || current.owner || current.keyRefused || current.input.platform === 'linux') return;
  current.checking ??= Promise.resolve().then(() => {
    current.check();
    return runProfileCheck(current.input, current.resources, limitMs);
  }).catch(error => checkNotCompleted('start', error)).finally(() => { current.checking = undefined; });
  return current.checking;
}
export function requestManagedRetirement(owner: Owner, diagnostic?: StartupDiagnostic) {
  if (!retirement || retirement.owner || retirement.keyRefused || !owner.dataOwnerId?.trim() || !Number.isSafeInteger(owner.generation)) return false;
  const customVersion = inspectCustomVersionHandoverState(retirement.input.source, retirement.input.platform);
  if (customVersion === 'defer' || customVersion === 'refuse') {
    retirement = undefined;
    return false;
  }
  if (retirement.input.platform === 'darwin') {
    try {
      requireMatch(retirement.credential);
      retirement.key = retirement.credential.read(diagnostic);
    } catch {
      retirement.keyRefused = true;
      return false;
    }
  }
  retirement.owner = { ...owner };
  return true;
}
export function pendingManagedRetirement(profile: string, owner: Owner) {
  if (!retirement?.owner || retirement.owner.dataOwnerId !== owner.dataOwnerId || retirement.owner.generation !== owner.generation) return;
  const { input, resources, scope, check, key } = retirement;
  check();
  const checkProfile = () => requireMatch(physical(verifiedSource(profile, input.source, input.platform)) === scope);
  checkProfile();
  const prepared = prepareCustomVersionForHandoverWithRollback(input.source, input.platform);
  if (!prepared.ready) {
    retirement = undefined;
    return;
  }
  const launch = async () => {
    check();
    checkProfile();
    const child = hostChild(input, resources, 'coordinate', managedBinding(input));
    await started(child, key);
    child.unref();
  };
  return Object.assign(launch, {
    restoreCustomVersionSelection: prepared.restoreIfAborted,
  });
}

export function managedHandoverStarted(input: Pick<Context, 'platform' | 'source' | 'appData'> & { region: string },
  diagnostic?: StartupDiagnostic) {
  try {
    if (input.platform === 'linux') return present(linuxCutoverPaths(input.appData, input.region).receipt);
    return (input.platform === 'win32' && isWindowsUpdateRunning(input)) ||
      present(join(input.source, 'handover-reboot.sqlite')) || isHostProfileAdopted(input.source, diagnostic);
  } catch (error) {
    diagnostic?.('managed-route', admissionDiagnosticCode(error));
    return true;
  }
}

export async function enterManagedDesktop(
  input: Installation,
  resources: string,
  verify: () => Promise<(() => void) & { readonly release?: CutoverReleaseIdentity }>,
  result?: string,
  diagnostic?: StartupDiagnostic,
  credential?: DesktopCredentialKey,
) {
  try {
    if (input.platform === 'win32' && isWindowsUpdateRunning(input)) return 'coordinate';
    const check = await verify();
    const verifiedInput: Installation = check.release && input.commit === undefined
      ? { ...input, commit: check.release.commit }
      : input;
    const route = await managedRoute(verifiedInput, result, diagnostic).catch(async (error: unknown) => {
      if ((result === 'VERIFY' || result === 'OFFLINE') && input.platform !== 'linux') {
        const found = await runProfileCheck(input, resources, GUIDANCE_CHECK_LIMIT_MS);
        if (!found.ok) process.stderr.write(`[cindy] profile-check ${describeProfileCheck(found)}\n`);
        explainRefusedEntry(error, input.source, found);
      }
      throw error;
    });
    check();
    if (route === 'attach' || route === 'legacy') return route;
    assertSamePhysicalFile(process.execPath, bundle(resources, input).desktop, input.platform);
    if (route === 'retire') {
      postponed = false;
      retirement = { input, resources, scope: physical(input.source, input.platform), check, credential };
      return route;
    }
    let key: Buffer | undefined;
    if (input.platform === 'darwin') {
      requireMatch(credential);
      key = await credential.readOrCreate(diagnostic);
      check();
    }
    const child = hostChild(input, resources, 'coordinate', managedBinding(input));
    await started(child, key);
    child.unref();
    return route;
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    diagnostic?.('managed-route', admissionDiagnosticCode(error));
    throw recoveryFailure('VERIFY');
  }
}

export function validateManagedServe(input: Installation, target: string, packaged: boolean,
  argv: string[], env: NodeJS.ProcessEnv) {
  const [command, handover, mode, binding, retiring] = argv;
  const phase = (['coordinate', 'preflight', 'start', 'check'] as const).find(value => mode === '--managed-handover=' + value);
  requireMatch(phase && argv.length === (phase === 'coordinate' ? 5 : 4) && (phase !== 'check' || input.platform !== 'linux'));
  requireMatch(packaged && env.CINDY_MANAGED_HANDOVER === '1' && env.CINDY_HOST_REGION === input.region &&
    env.CINDY_HOST_APP_DATA_DIR === input.appData && env.CINDY_HOST_DATA_DIR === target && locations(input).target === target &&
    command === 'serve' && handover === '--handover-to-host' && binding === '--profile-binding=' + phaseBinding(input, phase));
  if (phase === 'coordinate') requireMatch(/^--retiring-pid=[1-9]\d{0,9}$/.test(retiring));
  if (phase === 'preflight') {
    const existingReboot = readManagedReceipt(locations(input).file, input.platform === 'win32').reboot;
    requireMatch(
      input.platform !== 'linux' &&
      !isHostProfileAdopted(target) &&
      (!existingReboot || (input.platform === 'win32' && !isWindowsBootIdentityV2(existingReboot.boot))),
    );
  }
  if (phase === 'start' && !isHostProfileAdopted(target)) requireMatch(loadCheckpoint(input)?.started === true);
  return { phase, pid: Number(retiring?.slice('--retiring-pid='.length)), binding: binding.slice('--profile-binding='.length) };
}

export async function waitForRetiringDesktop(pid: number, signal: AbortSignal) {
  requireMatch(Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && pid !== process.pid);
  for (;;) {
    signal.throwIfAborted();
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(100, undefined, { signal });
  }
}

function managedAppData(input: Installation) {
  return input.platform === 'win32' ? verifyPhysicalPath(input.appData, 'directory', 'win32') : input.appData;
}

export function acquireManagedLock(input: Installation) {
  const appData = managedAppData(input);
  const path = join(appData, '.cindy-handover-' + input.region + '.sqlite');
  function identity() {
    requireMatch(appData === managedAppData(input));
    const stat = lstatSync(path, { bigint: true });
    requireMatch(stat.isFile() && stat.nlink === 1n && stat.ino && realpathSync.native(path) === path);
    return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  }
  const before = present(path) && identity();
  const lock = createSqliteExclusiveFileLock(path, file => {
    const db = new DatabaseSync(file);
    return { exec: sql => db.exec(sql), pragma: sql => db.exec('PRAGMA ' + sql), close: () => db.close() };
  });
  if (!lock.tryAcquire()) return null;
  try {
    const key = identity();
    requireMatch(!before || before === key);
    return { assertCurrent() { requireMatch(lock.isHeld() && key === identity()); }, release: lock.release };
  } catch (error) { lock.release(); throw error; }
}

function checkpointPath(input: Installation) {
  const { paths, file } = locations(input);
  const id = input.platform === 'linux' ? readLinuxCutover(paths).id : readManagedReceipt(file, input.platform === 'win32').transport.id;
  return join(managedAppData(input), '.cindy-handover-' + input.region + '-' + digest([id]) + '.json');
}

function loadCheckpoint(input: Installation): Checkpoint | null {
  const path = checkpointPath(input);
  if (!present(path)) return null;
  const entry = lstatSync(path, { bigint: true });
  requireMatch(entry.isFile() && entry.nlink === 1n && entry.size <= 16384n);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function ignoreAbandonedStart(error: unknown): undefined {
  if (!isManagedStartFailure(error) || error.kind !== 'start-abandoned') throw error;
}

async function waitUntilReady<T>(action: (signal: AbortSignal) => Promise<T>) {
  const limit = new AbortController();
  const timer = setTimeout(() => { limit.abort(); }, REOPEN_READY_LIMIT_MS);
  try { return await action(limit.signal); }
  catch (error) { throw limit.signal.aborted ? recoveryFailure('BUSY') : error; }
  finally { clearTimeout(timer); }
}

const STALE_STOP_NOT_STARTED_REASONS = new Set([
  'tasks_running',
  'requests_active',
  'stop_rejected',
  'stop_unauthorized',
  'instance_changed',
]);

type ChildPorts = {
  preflight(signal: AbortSignal): Promise<number | null>;
  start(): Promise<Pick<ReturnType<typeof spawn>, 'pid' | 'exitCode' | 'signalCode'>>;
  stopHost?(endpoint: CutoverEndpoint, signal: AbortSignal): Promise<ControlledHostStopResult>;
  stopStaleSessionHost?(
    endpoint: CutoverEndpoint,
    signal: AbortSignal,
    options?: { readonly timeoutMs: number; readonly requestTimeoutMs: number; readonly idleWaitMs: number },
  ): Promise<ControlledHostStopResult>;
  readLoginSession?(): Promise<string | null>;
};

export async function runManagedCoordinator(input: Context, pid: number, binding: string, processes: ChildPorts) {
  const { paths, file, target } = locations(input);
  requireMatch(input.managed && input.packaged && (input.platform !== 'win32' || input.windowsEnabled));
  const lock = acquireManagedLock(input);
  if (!lock) return;
  let result: 'VERIFY' | 'CLIENT' | 'BUSY' | 'REBOOT' | 'OFFLINE';
  try {
    await waitForRetiringDesktop(pid, AbortSignal.timeout(45_000));
    const opened = () => [physical(input.source, input.platform), physical(target)].join();
    const directories = opened();
    const check = () => { lock.assertCurrent(); requireMatch(binding === managedBinding(input) && directories === opened()); };
    check();
    const checkpoint = checkpointPath(input);
    const endpointFile = join(target, 'host-endpoint.json');
    const windows = input.platform === 'win32';
    const expectedRelease = expectedReleaseFor(input);
    const probe = await probeHostEndpoint(target, expectedRelease);
    const stale = probe.status === 'stale' ? probe.endpoint : undefined;
    const initialLive = probe.status === 'live';
    let launched: Awaited<ReturnType<ChildPorts['start']>> | undefined;
    let joined: CutoverEndpoint | undefined;
    const hostStarting = () => recoveryStage(unavailableHost(target)) === 'BUSY';
    const ports: ResumePorts = {
      exited: true, current: () => input, now: () => performance.now(),
      async lock() { return { assertCurrent: check, release: check }; },
      async forward() { throw recoveryFailure('BUSY'); },
      readMacReceipt: path => readManagedReceipt(path, windows),
      async preflight(_, signal) {
        check();
        while (hostStarting()) await delay(100, undefined, { signal });
        const existingReboot = readManagedReceipt(file, windows).reboot;
        if (!existingReboot || (windows && !isWindowsBootIdentityV2(existingReboot.boot))) {
          requireMatch(await processes.preflight(signal) === 75);
        }
        check();
        const { transport, reboot } = readManagedReceipt(file, windows);
        requireMatch(reboot && reboot.boot === input.boot);
        return { code: 'WRITER_RESTART_REQUIRED', receipt: transport.id, fingerprint: reboot.fingerprint };
      },
      load: () => loadCheckpoint(input),
      async publishOutsideProfile(_, record) {
        check();
        const staged = stageExclusiveFileSync(checkpoint, JSON.stringify(record), 0o600);
        check();
        renameSync(staged, checkpoint);
      },
      hostState: () => {
        if (!present(endpointFile)) return !launched && hostStarting() ? 'starting' : 'absent';
        if (joined) {
          try { return sameEndpoint(readEndpoint(target), joined) ? 'running' : 'stopped'; } catch { return 'stopped'; }
        }
        if (launched) {
          try {
            const current = readEndpoint(target);
            return current.pid === launched.pid && (!stale || current.instanceId !== stale.instanceId)
              ? 'running' : 'absent';
          } catch { return 'absent'; }
        }
        if (stale) {
          try {
            return sameEndpoint(readEndpoint(target), stale) ? 'absent' : 'running';
          } catch { return 'stopped'; }
        }
        return initialLive ? 'running' : 'stopped';
      },
      async start(_, signal) {
        check();
        signal.throwIfAborted();
        requireMatch(!launched);
        if (present(endpointFile)) requireMatch(stale && sameEndpoint(readEndpoint(target), stale));
        launched = await processes.start();
        requireMatch(launched.pid);
      },
      async waitForAdmission(_, signal) {
        for (;;) {
          check();
          if (present(endpointFile)) {
            let candidate: CutoverEndpoint | undefined;
            try { candidate = readEndpoint(target); }
            catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
            }
            if (candidate && (!launched || candidate.pid === launched.pid) && (!stale || candidate.instanceId !== stale.instanceId)) {
              endpointMatches(target, candidate);
              if (!launched) joined = candidate;
              return candidate;
            }
          }
          if (launched && launched.exitCode === 75 && !launched.signalCode) {
            const staleOnly = !present(endpointFile) || (!!stale && sameEndpoint(readEndpoint(target), stale));
            requireMatch(staleOnly);
            throw exitRebootError(75);
          }
          if (input.platform === 'linux' && launched && launched.exitCode !== null && launched.exitCode !== 0 &&
            !launched.signalCode && !present(endpointFile)) {
            throw exitUnadoptedError(launched.exitCode);
          }
          if (!launched && !hostStarting()) throw startAbandonedError();
          requireMatch(!launched || (launched.exitCode === null && !launched.signalCode));
          await delay(100, undefined, { signal });
        }
      },
    };
    if (isHostProfileAdopted(target)) {
      const plan = { ...input, source: windows ? target : input.source, target, sourceScope: physical(input.source, input.platform), argument: '--handover-to-host' } as const;
      if (input.platform === 'linux') verifyLinuxTarget(paths, probe.status === 'absent');
      const staleLoginSession = probe.status === 'live' && input.platform === 'darwin'
        && Boolean(probe.endpoint.loginSession)
        && isMacLoginSessionStale(
          probe.endpoint.loginSession,
          await (processes.readLoginSession ?? readMacLoginSessionId)().catch(() => null),
        );
      let keepLiveStaleSession = probe.status === 'live' && !staleLoginSession;
      if (!keepLiveStaleSession && staleLoginSession && probe.status === 'live') {
        const stopSignal = AbortSignal.timeout(REOPEN_START_LIMIT_MS);
        const staleStopTiming = {
          timeoutMs: REOPEN_START_LIMIT_MS,
          requestTimeoutMs: STALE_STOP_REQUEST_TIMEOUT_MS,
          idleWaitMs: STALE_STOP_IDLE_WAIT_MS,
        };
        const stopped = await (processes.stopStaleSessionHost
          ? processes.stopStaleSessionHost(probe.endpoint, stopSignal, staleStopTiming)
          : requestControlledHostStop(target, probe.endpoint, {
              upgrade: false,
              whenIdle: true,
              unlessBusy: true,
              ...staleStopTiming,
              signal: stopSignal,
            }));
        if (stopped.status === 'stopped') {
          const afterStop = await probeHostEndpoint(target, expectedRelease);
          if (afterStop.status !== 'absent') throw recoveryFailure('VERIFY');
        } else if (stopped.status === 'timeout') {
          throw recoveryFailure('BUSY');
        } else if (STALE_STOP_NOT_STARTED_REASONS.has(stopped.reason)) {
          const afterStop = await probeHostEndpoint(target, expectedRelease);
          if (afterStop.status === 'live' && sameEndpoint(afterStop.endpoint, probe.endpoint)) {
            keepLiveStaleSession = true;
          } else {
            throw recoveryFailure('BUSY');
          }
        } else {
          throw recoveryFailure('BUSY');
        }
      }
      if (keepLiveStaleSession) {
        check();
        result = 'CLIENT';
      } else {
        const signal = AbortSignal.timeout(REOPEN_START_LIMIT_MS);
        if (probe.status === 'incompatible') {
          const stopped = await (processes.stopHost
            ? processes.stopHost(probe.endpoint, signal)
            : requestControlledHostStop(target, probe.endpoint, { upgrade: true, signal }));
          if (stopped.status === 'timeout') throw recoveryFailure('BUSY');
          if (stopped.status !== 'stopped') throw recoveryFailure('VERIFY');
          const afterStop = await probeHostEndpoint(target, expectedRelease);
          if (afterStop.status !== 'absent') throw recoveryFailure('VERIFY');
        }
        try {
          let endpoint = probe.status !== 'incompatible' && !staleLoginSession && hostStarting()
            ? await waitUntilReady(limit => ports.waitForAdmission(plan, limit).catch(ignoreAbandonedStart)) : undefined;
          if (!endpoint) {
            const left = input.platform === 'linux' ? undefined : readManagedReceipt(file, windows);
            if (left?.reboot?.boot === input.boot && !left.cleanExit) throw exitRebootError();
            await ports.start(plan, probe.status === 'incompatible' || staleLoginSession ? signal : AbortSignal.timeout(REOPEN_START_LIMIT_MS));
            endpoint = await waitUntilReady(limit => ports.waitForAdmission(plan, limit));
          }
          await authenticateCutoverClient(target, endpoint, expectedRelease);
          endpointMatches(target, endpoint);
          if (input.platform === 'linux') verifyLinuxTarget(paths, false);
          check();
          const prior = loadCheckpoint(input);
          if (prior?.recovery) {
            const { recovery: _cleared, ...cleaned } = prior;
            await ports.publishOutsideProfile(input.source, cleaned);
            requireMatch(sameCheckpointRecord(loadCheckpoint(input), cleaned));
          }
          result = 'CLIENT';
        } catch (error) {
          if (isManagedStartFailure(error) && error.kind === 'spawn-not-started') {
            check();
            requireMatch(!launched && ports.hostState(plan) === 'absent');
            result = 'OFFLINE';
          } else if (isManagedStartFailure(error) && error.kind === 'exit-reboot') {
            check();
            const snap = input.platform === 'linux' ? null : readManagedReceipt(file, windows);
            const expectedBinding = digest([input.platform, input.region, input.machine, recorded(input.source, input.platform), recorded(target)]);
            const existing = loadCheckpoint(input);
            const decision = snap ? evaluateAdoptedReboot({
              platform: input.platform,
              adopted: isHostProfileAdopted(target),
              hostState: ports.hostState(plan),
              ledgerStage: recoveryStage(unavailableHost(target)),
              exitCode: error.exitCode ?? null,
              signalCode: launched?.signalCode ?? null,
              currentBoot: input.boot,
              machine: input.machine,
              expectedScope: profileWitnessScope(target, input.platform),
              expectedBinding,
              transport: snap.transport,
              witness: snap.reboot,
              existingCheckpoint: existing,
            }) : { allow: false as const };
            requireMatch(decision.allow && snap);
            const next: Checkpoint = {
              id: snap.transport.id,
              owner: snap.transport.owner,
              generation: snap.transport.generation,
              boot: snap.transport.boot,
              witnessBoot: existing?.witnessBoot ?? snap.transport.boot,
              binding: expectedBinding,
              fingerprint: existing?.fingerprint ?? decision.recovery.fingerprint,
              started: true,
              recovery: decision.recovery,
            };
            await ports.publishOutsideProfile(input.source, next);
            check();
            requireMatch(sameCheckpointRecord(loadCheckpoint(input), next));
            const rechecked = readManagedReceipt(file, windows);
            requireMatch(rechecked.reboot && rechecked.reboot.boot === decision.recovery.boot &&
              rechecked.reboot.fingerprint === decision.recovery.fingerprint &&
              (!windows || rechecked.reboot.clean === null));
            result = 'REBOOT';
          } else {
            throw error;
          }
        }
      }
    } else {
      const outcome = await createProfileHandoverLauncher(ports)();
      check();
      result = outcome.stage === 'awaiting_system_reboot' ? 'REBOOT'
        : outcome.stage === 'authenticated' ? 'CLIENT'
          : outcome.stage === 'endpoint' ? 'OFFLINE' : outcome.stage === 'timeout' ? 'BUSY' : 'VERIFY';
    }
  } catch (error) {
    const stage = recoveryStage(error);
    result = stage === 'BUSY' ? 'BUSY' : stage === 'OFFLINE' ? 'OFFLINE' : 'VERIFY';
  }
  finally { lock.release(); }
  return result;
}

export async function managedServe(layout: { packaged: boolean; version: string; commit?: string }, appData: string, region: string,
  target: string, readBoot: () => Promise<{ machine: string; boot: string }>, adoptKey: (key: Buffer) => void,
  checkProfile: (profile: string, hostOwned: boolean) => Promise<ProfileCheck>) {
  requireMatch(region === 'cn' || region === 'global');
  const input = { region, appData, platform: process.platform, version: layout.version,
    ...(layout.commit !== undefined ? { commit: layout.commit } : {}),
    source: linuxCutoverPaths(appData, region).source } as const;
  const { phase, pid, binding } = validateManagedServe(input, target, layout.packaged, process.argv.slice(2), process.env);
  const resources = dirname(dirname(dirname(process.argv[1])));
  const install = bundle(resources, input);
  assertSamePhysicalFile(process.execPath, install.node, input.platform);
  assertSamePhysicalFile(process.argv[1], install.main, input.platform);
  if (phase === 'check') {
    const hostOwned = isHostProfileAdopted(target) && recoveryStage(unavailableHost(target)) !== 'PENDING';
    const answer = formatProfileCheck(await checkProfile(target, hostOwned));
    await new Promise<void>(done => { process.stdout.write(answer, () => { done(); }); });
    process.exit(0);
  }
  const key = process.platform === 'darwin' && phase !== 'preflight' ? await receiveCredentialKey() : undefined;
  if (phase === 'coordinate') {
    if (process.platform === 'darwin' && process.uptime() < 1.1) await delay(1100);
    const result = await runManagedCoordinator({ ...input, ...await readBoot(), managed: true, packaged: true, windowsEnabled: true },
      pid, binding, {
        async preflight(signal) {
          const child = hostChild(input, resources, 'preflight', binding);
          const [code] = await once(child, 'exit', { signal });
          return code;
        },
        async start() {
          const child = hostChild(input, resources, 'start', binding);
          try {
            await started(child, key);
          } catch (error) {
            if (child.pid === undefined) throw spawnNotStartedError(error);
            throw error;
          }
          child.unref();
          return child;
        },
      });
    if (result) {
      const next = spawn(install.desktop, ['--profile-handover-result=' + result], {
        detached: true, stdio: 'ignore', env: {
          ...managedHostEnvironment(process.platform),
          ...(process.env.NODE_USE_SYSTEM_CA === '0' ? { NODE_USE_SYSTEM_CA: '0' } : {}),
        },
      });
      await once(next, 'spawn');
      next.unref();
    }
    process.exit(0);
  }
  if (key) adoptKey(key);
  return phase;
}
