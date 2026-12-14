import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import {
  authenticateCutoverClient, cutoverScope, retirementFileIdentity, type CutoverEndpoint,
} from './host-cutover-launch.js';
import { linuxCutoverPaths, linuxDesktopTarget, readLinuxCutover } from './linuxCutoverBinding.js';

type Context = Readonly<{
  packaged: boolean;
  managed: boolean;
  platform: NodeJS.Platform;
  region: 'global' | 'cn';
  version: string;
  appData: string;
  source: string;
  boot: string;
  machine: string;
}>;
type Owner = Readonly<{ dataOwnerId: string | null; generation: number }>;
type Target = Readonly<Context & { target: string; sourceScope: string; argument: '--handover-to-host' }>;
type Retirement = Readonly<{ id: string; boot: string; owner: string; generation: number }>;
type MacSnapshot = {
  transport: Retirement & { scope: string; identity: string };
  reboot: null | { scope: string; machine: string; boot: string; fingerprint: string };
};
type Checkpoint = Readonly<Retirement & { binding: string; fingerprint: string | null; started: boolean }>;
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
  readMacReceipt(file: string): MacSnapshot;
  preflight(target: Target, deadline: AbortSignal): Promise<{ code: string; receipt: string; fingerprint: string }>;
  load(source: string): Checkpoint | null;
  publishOutsideProfile(source: string, checkpoint: Checkpoint): Promise<void>;
  hostState(target: Target): 'absent' | 'running' | 'stopped';
  start(target: Target, deadline: AbortSignal): Promise<void>;
  waitForAdmission(target: Target, deadline: AbortSignal): Promise<Readonly<CutoverEndpoint>>;
}

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const hash = /^[0-9a-f]{64}$/;
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error('HANDOVER_UNVERIFIED');
}

function physical(path: string) {
  requireMatch(path === realpathSync.native(path) && path === path.trim());
  return cutoverScope(path);
}

function receipt(ports: ProfileHandoverPorts, plan: Target, fingerprint?: string): Retirement {
  if (plan.platform === 'linux') {
    const row = readLinuxCutover(linuxCutoverPaths(plan.appData, plan.region));
    requireMatch(typeof row.generation === 'number');
    return { ...row, generation: row.generation };
  }
  const file = join(plan.source, 'handover-reboot.sqlite');
  const identity = retirementFileIdentity(file);
  const { transport, reboot } = ports.readMacReceipt(file);
  requireMatch(retirementFileIdentity(file) === identity && transport.identity === identity &&
    transport.scope === plan.sourceScope && /^[a-f0-9]{48}$/.test(transport.id));
  if (fingerprint !== undefined) {
    const stat = lstatSync(plan.source, { bigint: true });
    const scope = digest([[plan.source, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)], null]);
    requireMatch(hash.test(fingerprint) && reboot && reboot.scope === scope && reboot.machine === plan.machine &&
      reboot.boot === transport.boot && reboot.fingerprint === fingerprint);
  }
  return transport;
}

function endpointMatches(profile: string, expected: CutoverEndpoint) {
  const file = join(profile, 'host-endpoint.json');
  const stat = lstatSync(file, { bigint: true });
  requireMatch(stat.isFile() && stat.nlink === 1n && stat.size <= 16_384);
  const url = new URL(expected.baseUrl);
  requireMatch(url.origin === expected.baseUrl && url.port && Number(url.port) > 0);
  const current: unknown = JSON.parse(readFileSync(file, 'utf8'));
  requireMatch(current && typeof current === 'object' && 'pid' in current && current.pid === expected.pid &&
    'instanceId' in current && current.instanceId === expected.instanceId &&
    'baseUrl' in current && current.baseUrl === expected.baseUrl);
}

export function createProfileHandoverLauncher(ports: ProfileHandoverPorts) {
  let pending: Promise<ProfileHandoverResult> | undefined;
  async function run(): Promise<ProfileHandoverResult> {
    let stage: Stage = 'binding';
    try {
      const initial = { ...ports.current() };
      const { packaged, managed, platform, version, region, source, appData, machine, boot } = initial;
      if (!packaged || !managed || (platform !== 'darwin' && platform !== 'linux')) return { stage: 'disabled' };
      const paths = linuxCutoverPaths(appData, region);
      requireMatch(version.trim() && version === version.trim() && source === paths.source &&
        hash.test(machine) && boot.startsWith(platform + ':') &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(boot.slice(platform.length + 1)) &&
        !boot.endsWith(':00000000-0000-0000-0000-000000000000'));
      const target = platform === 'darwin' ? source : paths.target;
      const sourceScope = physical(source);
      const plan: Target = Object.freeze({ ...initial, sourceScope, target, argument: '--handover-to-host' });
      let targetScope = lstatSync(target, { bigint: true, throwIfNoEntry: false }) && physical(target);
      const check = () => {
        const now = ports.current();
        requireMatch((Object.keys(initial) as (keyof Context)[]).every(key => now[key] === initial[key]) &&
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
        async function bounded<T>(action: (signal: AbortSignal) => Promise<T>) {
          guard();
          const start = ports.now();
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error()); }, 10_000);
          });
          try {
            const result = await Promise.race([action(controller.signal), timeout]);
            const elapsed = ports.now() - start;
            if (!(elapsed >= 0 && elapsed < 10_000)) controller.abort();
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
        const binding = () => digest([platform, version, region, machine, sourceScope, targetScope]);
        const publish = async (next: Checkpoint) => {
          guard();
          await ports.publishOutsideProfile(source, Object.freeze(next));
          guard();
          const stored = ports.load(source);
          requireMatch(stored && (Object.keys(next) as (keyof Checkpoint)[]).every(key => stored[key] === next[key]));
        };
        const saved = ports.load(source);
        if (saved === null) {
          stage = 'retirement';
          const owner = Object.freeze({ ...ports.owner() });
          if (!owner.dataOwnerId?.trim()) return { stage: 'owner_required' };
          requireMatch(Number.isSafeInteger(owner.generation) && ports.holdsDesktopSingleton() &&
            !isHostProfileAdopted(source) && ports.hostState(plan) === 'absent');
          const existing = platform === 'darwin' ? join(source, 'handover-reboot.sqlite') : paths.receipt;
          requireMatch(!lstatSync(existing, { bigint: true, throwIfNoEntry: false }));
          await bounded(signal => ports.retire(plan, owner, signal));
          const after = ports.owner();
          requireMatch(ports.holdsDesktopSingleton() && after.dataOwnerId === owner.dataOwnerId &&
            after.generation === owner.generation);
          targetScope ??= physical(target);
          const { id, owner: account, generation, boot: closed } = receipt(ports, plan);
          requireMatch(account === owner.dataOwnerId && generation === owner.generation && closed === boot);
          stage = 'exit';
          await bounded(signal => ports.waitForDesktopExit(plan, signal));
          let fingerprint: string | null = null;
          requireMatch(!ports.holdsDesktopSingleton());
          if (platform === 'darwin') {
            stage = 'witness';
            const result = await bounded(signal => ports.preflight(plan, signal));
            requireMatch(result.code === 'WRITER_RESTART_REQUIRED' && result.receipt === id && hash.test(result.fingerprint));
            fingerprint = result.fingerprint;
          }
          const verify = () => {
            const row = receipt(ports, plan, fingerprint ?? undefined);
            requireMatch(row.id === id && row.owner === account && row.generation === generation && row.boot === boot);
          };
          verify();
          stage = 'checkpoint';
          await publish({ id, owner: account, generation, boot, binding: binding(), fingerprint, started: false });
          verify();
          return { stage: 'awaiting_system_reboot' };
        }
        const checkpoint = Object.freeze({ ...saved });
        requireMatch(targetScope && checkpoint.binding === binding() && typeof checkpoint.started === 'boolean' &&
          (platform === 'darwin' ? typeof checkpoint.fingerprint === 'string' && hash.test(checkpoint.fingerprint)
            : checkpoint.fingerprint === null));
        const verify = (withWitness: boolean) => {
          guard();
          const row = receipt(ports, plan, withWitness ? checkpoint.fingerprint ?? undefined : undefined);
          requireMatch(row.id === checkpoint.id && row.boot === checkpoint.boot && row.owner === checkpoint.owner &&
            row.generation === checkpoint.generation && row.owner && Number.isSafeInteger(row.generation));
        };
        if (boot === checkpoint.boot) {
          requireMatch(!checkpoint.started && ports.hostState(plan) === 'absent');
          verify(true);
          return { stage: 'awaiting_system_reboot' };
        }
        stage = 'startup';
        const state = ports.hostState(plan);
        verify(state === 'absent');
        if (state === 'absent') {
          requireMatch(!checkpoint.started);
          await publish({ ...checkpoint, started: true });
          verify(true);
          requireMatch(ports.hostState(plan) === 'absent');
          await bounded(signal => ports.start(plan, signal));
        } else requireMatch(state === 'running');
        stage = 'endpoint';
        const endpoint = Object.freeze({ ...await bounded(signal => ports.waitForAdmission(plan, signal)) });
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
    } catch { return { stage }; }
  }
  return () => pending ??= Promise.resolve().then(run).finally(() => { pending = undefined; });
}
