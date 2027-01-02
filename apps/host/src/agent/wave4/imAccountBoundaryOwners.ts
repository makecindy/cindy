import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { acquireImAccountBoundary, ImAccountScopeClosedError, isImAccountGenerationCurrent } from '../../../../desktop/src/main/im/accountBoundary.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Owner = { dataOwnerId: string | null; ownerGeneration: number };
type ExclusivityKey = string;
type RegionalClaimState = 'starting' | 'active' | 'draining' | 'unconfirmed';

export type RegionalImChannelDispatcher = (
  request: HostIpcHandlerContext,
  channel: string,
) => ((args: readonly unknown[]) => Promise<unknown>) | null;

export interface LocalImHandoffTarget {
  readonly profile: string;
  readonly dataOwnerId: string;
  readonly ownerGeneration: number;
}

export interface LocalImHandoffParticipant {
  readonly id?: string;
  retire(target: LocalImHandoffTarget): Promise<void>;
}

export interface RegionalImHandoffInput {
  readonly profileDir: string;
  readonly owner: Owner;
  readonly signal: AbortSignal;
  drain(): Promise<void>;
}

export type RegionalWecomPublisher = (markdown: string, check: () => void, beforeSend?: () => Promise<void>) => Promise<void>;

export interface RegionalImHandoffClaim {
  markActive(dispatch?: RegionalImChannelDispatcher, whenTeamReady?: () => Promise<void>, publishWecom?: RegionalWecomPublisher): void;
  markDraining(draining: Promise<void>): void;
  markUnconfirmed(): void;
  release(): void;
}

interface RegionalClaimRecord {
  readonly token: symbol;
  readonly key: ExclusivityKey;
  readonly ownerGeneration: number;
  readonly signal: AbortSignal;
  readonly drain: () => Promise<void>;
  state: RegionalClaimState;
  dispatch: RegionalImChannelDispatcher | undefined;
  whenTeamReady: (() => Promise<void>) | undefined;
  publishWecom?: RegionalWecomPublisher | undefined;
  draining: Promise<void> | undefined;
}

const localParticipantsByProfile = new Map<string, Set<LocalImHandoffParticipant>>();
const regionalClaimsByKey = new Map<ExclusivityKey, RegionalClaimRecord>();
const accountQueues = new Map<ExclusivityKey, Promise<unknown>>();
const transitionScope = new AsyncLocalStorage<Set<ExclusivityKey>>();

function canonicalProfile(profile: string): string {
  return realpathSync.native(profile);
}

export function imAccountBoundaryKey(profile: string, owner: Owner) {
  return JSON.stringify([canonicalProfile(profile), owner.dataOwnerId, owner.ownerGeneration]);
}

export function imAccountExclusivityKey(profile: string, dataOwnerId: string): ExclusivityKey {
  return JSON.stringify([canonicalProfile(profile), dataOwnerId]);
}

function assertNotReentrant(key: ExclusivityKey): void {
  if (transitionScope.getStore()?.has(key)) {
    throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_REENTRANT');
  }
}

function isReentrantError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('IM_TRANSPORT_CLOSE_REENTRANT');
}

function runAccountTransition<T>(key: ExclusivityKey, fn: () => Promise<T>): Promise<T> {
  assertNotReentrant(key);
  const previous = accountQueues.get(key) ?? Promise.resolve();
  const nextScope = new Set(transitionScope.getStore() ?? []);
  nextScope.add(key);
  const run = previous.catch(() => undefined).then(() => transitionScope.run(nextScope, fn));
  const tail = run.then(() => undefined, () => undefined);
  accountQueues.set(key, tail);
  void tail.finally(() => {
    if (accountQueues.get(key) === tail) accountQueues.delete(key);
  });
  return run;
}

async function settleRegionalClaimForTakeover(existing: RegionalClaimRecord, expectedGeneration: number): Promise<void> {
  if (existing.state === 'draining') {
    const inFlight = existing.draining;
    if (inFlight) {
      try {
        await inFlight;
      } catch (error) {
        if (isReentrantError(error)) throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_REENTRANT');
        throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_UNCONFIRMED');
      }
      if (regionalClaimsByKey.get(existing.key) !== existing) return;
    }
  }
  if (existing.state === 'unconfirmed' || existing.signal.aborted || existing.ownerGeneration !== expectedGeneration) {
    try {
      await existing.drain();
    } catch (error) {
      if (isReentrantError(error)) throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_REENTRANT');
      throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
    if (regionalClaimsByKey.get(existing.key) === existing) {
      throwIpcError('PRECONDITION_FAILED', 'IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
    return;
  }
  throwIpcError('PRECONDITION_FAILED', 'IM_REGIONAL_HANDOVER_ACTIVE');
}

export function registerLocalImHandoffParticipant(
  profileDir: string,
  participant: LocalImHandoffParticipant,
): () => void {
  const profile = canonicalProfile(profileDir);
  let bucket = localParticipantsByProfile.get(profile);
  if (!bucket) {
    bucket = new Set();
    localParticipantsByProfile.set(profile, bucket);
  }
  bucket.add(participant);
  return () => {
    bucket?.delete(participant);
    if (bucket && bucket.size === 0) localParticipantsByProfile.delete(profile);
  };
}

export function isRegionalImHandoffActive(profileDir: string, owner: Owner | null | undefined): boolean {
  if (!owner?.dataOwnerId) return false;
  return regionalClaimsByKey.has(imAccountExclusivityKey(profileDir, owner.dataOwnerId));
}

function activeRegionalClaim(profileDir: string, owner: Owner | null | undefined): RegionalClaimRecord | null {
  if (!owner?.dataOwnerId) return null;
  const claim = regionalClaimsByKey.get(imAccountExclusivityKey(profileDir, owner.dataOwnerId));
  if (!claim || claim.state !== 'active' || claim.ownerGeneration !== owner.ownerGeneration || claim.signal.aborted) {
    return null;
  }
  return claim;
}

export function isRegionalImClaimActive(profileDir: string, owner: Owner | null | undefined): boolean {
  return activeRegionalClaim(profileDir, owner) !== null;
}

export function resolveActiveRegionalImOperation(
  profileDir: string,
  owner: Owner | null | undefined,
  request: HostIpcHandlerContext,
  channel: string,
): ((args: readonly unknown[]) => Promise<unknown>) | null {
  return activeRegionalClaim(profileDir, owner)?.dispatch?.(request, channel) ?? null;
}

export const activeRegionalWecomPublisher = (profileDir: string, owner: Owner | null | undefined) =>
  activeRegionalClaim(profileDir, owner)?.publishWecom ?? null;

export async function waitForRegionalImTeamReady(
  profileDir: string,
  owner: Owner | null | undefined,
): Promise<void> {
  if (!owner?.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Regional IM teammate runtime unavailable');
  const claim = regionalClaimsByKey.get(imAccountExclusivityKey(profileDir, owner.dataOwnerId));
  if (!claim || claim.state !== 'active' || claim.ownerGeneration !== owner.ownerGeneration || claim.signal.aborted || !claim.whenTeamReady) {
    throwIpcError('PRECONDITION_FAILED', 'Regional IM teammate runtime unavailable');
  }
  await claim.whenTeamReady();
}

export async function prepareLocalImActivation(
  profileDir: string,
  owner: Owner | null | undefined,
): Promise<void> {
  if (!owner?.dataOwnerId) return;
  const key = imAccountExclusivityKey(profileDir, owner.dataOwnerId);
  await runAccountTransition(key, async () => {
    while (true) {
      const existing = regionalClaimsByKey.get(key);
      if (!existing) return;
      await settleRegionalClaimForTakeover(existing, owner.ownerGeneration);
    }
  });
}

export async function acquireRegionalImHandoff(input: RegionalImHandoffInput): Promise<RegionalImHandoffClaim> {
  input.signal.throwIfAborted();
  if (!input.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Regional IM owner unavailable');
  const dataOwnerId = input.owner.dataOwnerId;
  const profile = canonicalProfile(input.profileDir);
  const key = imAccountExclusivityKey(profile, dataOwnerId);
  return runAccountTransition(key, async () => {
    input.signal.throwIfAborted();
    while (true) {
      const existing = regionalClaimsByKey.get(key);
      if (!existing) break;
      await settleRegionalClaimForTakeover(existing, input.owner.ownerGeneration);
      input.signal.throwIfAborted();
    }
    const record: RegionalClaimRecord = {
      token: Symbol('regional-im-handoff'),
      key,
      ownerGeneration: input.owner.ownerGeneration,
      signal: input.signal,
      drain: input.drain,
      state: 'starting',
      dispatch: undefined,
      whenTeamReady: undefined,
      draining: undefined,
    };
    regionalClaimsByKey.set(key, record);
    try {
      const participants = [...(localParticipantsByProfile.get(profile) ?? [])];
      const target: LocalImHandoffTarget = {
        profile,
        dataOwnerId,
        ownerGeneration: input.owner.ownerGeneration,
      };
      const results = await Promise.allSettled(participants.map(participant => participant.retire(target)));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
      input.signal.throwIfAborted();
    } catch (error) {
      if (regionalClaimsByKey.get(key) === record) regionalClaimsByKey.delete(key);
      throw error;
    }
    const isCurrent = () => regionalClaimsByKey.get(key) === record;
    return {
      markActive(dispatch, whenTeamReady, publishWecom) {
        if (!isCurrent()) return;
        record.state = 'active';
        record.publishWecom = publishWecom;
        record.dispatch = dispatch;
        record.whenTeamReady = whenTeamReady;
        record.draining = undefined;
      },
      markDraining(draining: Promise<void>) {
        if (!isCurrent()) return;
        record.state = 'draining';
        record.dispatch = undefined;
        record.whenTeamReady = undefined;
        record.draining = draining;
      },
      markUnconfirmed() {
        if (!isCurrent()) return;
        record.state = 'unconfirmed';
        record.dispatch = undefined;
        record.whenTeamReady = undefined;
        record.draining = undefined;
      },
      release() {
        if (!isCurrent()) return;
        record.dispatch = undefined;
        record.whenTeamReady = undefined;
        record.draining = undefined;
        regionalClaimsByKey.delete(key);
      },
    };
  });
}

export function holdImAccountBoundary(profile: string, owner: Owner, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!owner.dataOwnerId) throw new ImAccountScopeClosedError();
  const key = imAccountBoundaryKey(profile, owner);
  const { generation, release } = acquireImAccountBoundary(key);
  let released = false;
  signal?.addEventListener('abort', release, { once: true });
  return {
    assertCurrent() {
      signal?.throwIfAborted();
      if (released || !isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    },
    release() {
      released = true;
      release();
      return isImAccountGenerationCurrent(generation) ? null : generation;
    },
  };
}
