import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Routine, RoutineState } from '@cindy/maker-scheduler';

import { todoCheckRoutineId } from '../bot-autonomy/todoCheckRoutine.js';
import { UNSENT_WORK_KINDS } from '../../shared/unsentWork.js';
import type { HostSwitchPostponeReason } from '../../shared/windowSlashCommands.js';
import type { ProviderShareActivity } from '../device-link/providerShareActivityCore.js';
import type { SelfHostedRelayActivity } from '../device-link/selfHostedRelayActivityCore.js';
import { createLogger } from '../logger.js';
import { describeProfileCheck, type ProfileCheck } from '../managedProfileCheckCore.js';
import { TEAMMATE_V2_RECEIPT_FILE } from './botProjectMemory.js';
import { botProfileDir } from './botProfileFolder.js';

const log = createLogger('maker-ipc:bot-v1-routines');

export function v1RoutinesFile(ownerRoot: string): string {
  return path.join(ownerRoot, 'routines', 'routines.json');
}

export async function readV1RoutineState(ownerRoot: string): Promise<{ state: RoutineState | null; unreadable: string | null }> {
  let raw: string;
  try {
    raw = await readFile(v1RoutinesFile(ownerRoot), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: null, unreadable: null };
    throw error;
  }
  try {
    const state = JSON.parse(raw) as Partial<RoutineState> | null;
    if (!state || typeof state !== 'object' || !Array.isArray(state.routines)) throw new Error('not a routine state');
    return { state: state as RoutineState, unreadable: null };
  } catch (error) {
    log.warn('V1 routines file unreadable; left as it is', { error: String(error) });
    return { state: null, unreadable: raw };
  }
}

export function isRetiredV1Routine(routine: Routine): boolean {
  return routine.builtin === 'nightly-learning' || routine.builtin === 'follow-up' || routine.id === todoCheckRoutineId(routine.botId);
}

async function unconvertedRoutineOwners(ownerRoot: string): Promise<Set<string> | null> {
  const read = await readV1RoutineState(ownerRoot).catch(() => null);
  if (!read || read.unreadable !== null) return null;
  return new Set((read.state?.routines ?? [])
    .filter(routine => typeof routine?.id === 'string' && typeof routine.botId === 'string' && !isRetiredV1Routine(routine))
    .map(routine => routine.botId));
}

export async function mayHaveUnconvertedRoutines(ownerRoot: string): Promise<boolean> {
  return (await unconvertedRoutineOwners(ownerRoot))?.size !== 0;
}

export async function buddiesWithUnconvertedRoutines<T extends { id: string }>(ownerRoot: string, buddies: readonly T[]): Promise<T[]> {
  const owners = await unconvertedRoutineOwners(ownerRoot);
  if (owners) return buddies.filter(({ id }) => owners.has(id));
  const converted = await Promise.all(buddies.map(({ id }) =>
    stat(path.join(botProfileDir(ownerRoot, id), TEAMMATE_V2_RECEIPT_FILE)).then(() => true, () => false)));
  return buddies.filter((_, index) => !converted[index]);
}

export type RoutineHandoverPostponeReason = HostSwitchPostponeReason;

export function createRoutineHandoverGate(ports: {
  handingOver(): boolean;
  working(): Promise<readonly string[]>;
  unsent(): Promise<readonly string[]>;
  notInApplications(): boolean;
  sharing(): Promise<ProviderShareActivity>;
  selfHostedRelay(): SelfHostedRelayActivity;
  stayNow(): RoutineHandoverPostponeReason | null;
  ownerRoot(): string;
  waiting(): Promise<Array<{ name: string }>>;
  check(): Promise<ProfileCheck | undefined>;
  retire(): boolean;
  postpone(reason: RoutineHandoverPostponeReason): void;
  hint(reason: RoutineHandoverPostponeReason): boolean;
  show(names: string[]): boolean;
  notify(names: string[]): boolean;
  onShowable(watcher: () => void): () => void;
}) {
  const waiting = () => ports.waiting().catch(error => {
    log.warn('unconverted buddy routines could not be checked before handover', { error: String(error) });
    return null;
  });
  let postponed = false;
  let retired = false;
  const settled = () => postponed || retired;
  const tell = (names: string[]) => {
    if (retired) return;
    if (ports.show(names) || ports.notify(names)) return;
    const root = ports.ownerRoot();
    const stop = ports.onShowable(() => { if (retired || ports.ownerRoot() !== root || ports.show(names)) stop(); });
  };
  const postpone = (reason: RoutineHandoverPostponeReason) => {
    if (settled()) return;
    postponed = true;
    ports.postpone(reason);
    if (ports.hint(reason)) return;
    const stop = ports.onShowable(() => { if (retired || ports.hint(reason)) stop(); });
  };
  const stayForNotInApplications = (root: string): boolean => {
    if (!ports.notInApplications()) return false;
    if (settled() || ports.ownerRoot() !== root) return true;
    log.info('handover postponed to the next start: Cindy is not in the Applications folder');
    postpone('not-in-applications');
    return true;
  };
  const stayForSharing = async (root: string) => {
    const sharing = await ports.sharing();
    if (settled() || ports.ownerRoot() !== root) return true;
    if (sharing === 'none') return false;
    log.info('handover postponed to the next start: models are shared from this computer', { sharing });
    postpone(sharing === 'sharing' ? 'sharing' : 'check');
    return true;
  };
  const stayForSelfHostedRelay = (root: string): boolean => {
    const relay = ports.selfHostedRelay();
    if (settled() || ports.ownerRoot() !== root) return true;
    if (relay === 'none') return false;
    log.info('handover postponed to the next start: self-hosted relay is enabled on this computer', { relay });
    postpone(relay === 'active' ? 'self-hosted-relay' : 'check');
    return true;
  };
  const handOverOnce = async (root: string) => {
    if (settled() || stayForNotInApplications(root) || await stayForSharing(root) || stayForSelfHostedRelay(root)) return;
    const before = await ports.working();
    if (settled()) return;
    const result = await ports.check();
    if (settled()) return;
    if (result?.ok === false) {
      log.warn(`handover postponed to the next start: the profile check did not pass ${describeProfileCheck(result)}`);
      postpone('check');
      return;
    }
    const workingBefore = result?.ok ? [...before, ...await ports.working()] : [];
    if (settled() || ports.ownerRoot() !== root || (result && !ports.handingOver())) return;
    if (workingBefore.length) {
      log.info('handover postponed to the next start: work was in progress', { reasons: [...new Set(workingBefore)] });
      postpone(ports.stayNow() ?? 'busy');
      return;
    }
    if (stayForNotInApplications(root) || await stayForSharing(root) || stayForSelfHostedRelay(root)) return;
    const unsent = await ports.unsent();
    if (settled()) return;
    const workingAfter = result?.ok ? await ports.working() : [];
    if (settled() || ports.ownerRoot() !== root || (result && !ports.handingOver())) return;
    const reasons = [...new Set([...workingAfter, ...unsent])];
    const stay = ports.stayNow();
    if (stay) {
      log.info('handover postponed to the next start: Desktop became needed during the last checks', { reason: stay });
      postpone(stay);
    } else if (!reasons.length) {
      if (ports.retire()) retired = true;
    } else {
      log.info('handover postponed to the next start: work was in progress or not sent', { reasons });
      const hasUnsent = unsent.some(reason => (UNSENT_WORK_KINDS as readonly string[]).includes(reason));
      postpone(workingAfter.length > 0 ? 'busy' : hasUnsent ? 'unsent' : 'check');
    }
  };
  const running = new Map<string, Promise<void>>();
  const handOver = (root: string) => {
    if (!running.has(root)) running.set(root, handOverOnce(root).finally(() => running.delete(root)));
    return running.get(root)!;
  };
  return {
    async signedIn(): Promise<void> {
      if (settled()) return;
      const root = ports.ownerRoot();
      if (stayForNotInApplications(root)) return;
      if (!await mayHaveUnconvertedRoutines(root) && !settled() && ports.ownerRoot() === root) await handOver(root);
    },
    async upgraded(): Promise<void> {
      if (settled() || !ports.handingOver()) return;
      const root = ports.ownerRoot();
      if (stayForNotInApplications(root)) return;
      const left = await waiting();
      if (settled() || ports.ownerRoot() !== root || !ports.handingOver()) return;
      if (left?.length === 0) {
        const reasons = await ports.working();
        if (settled() || ports.ownerRoot() !== root || !ports.handingOver()) return;
        if (reasons.length && !running.has(root)) {
          if (stayForNotInApplications(root) || await stayForSharing(root) || !ports.handingOver() || stayForSelfHostedRelay(root)) return;
          log.info('handover postponed to the next start: work is in progress', { reasons });
          postpone('busy');
        } else {
          await handOver(root);
        }
      } else {
        log.warn('handover postponed: buddy routines not converted', { count: left?.length ?? null });
        tell(left?.map(({ name }) => name) ?? []);
      }
    },
    async blocked(): Promise<boolean> {
      return await mayHaveUnconvertedRoutines(ports.ownerRoot()) && (await waiting())?.length !== 0;
    },
  };
}
