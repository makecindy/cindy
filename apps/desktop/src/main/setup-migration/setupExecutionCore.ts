import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { LockedPublication } from '../maker-host/override-settings-file.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { atomicWriteFileSync, renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';

export type SetupCheck = (finish?: () => void, phase?: 'item') => Promise<void>;
export type SetupWriter = {
  assertCurrent(): void;
  check(): Promise<void>;
  publishLocked: LockedPublication;
  recordWritten(names: readonly string[]): void;
};
export type SetupRecordedWrites = { has(name: string): boolean };

export type SetupStep = 'ssh-key' | 'transfer';
const steps: readonly SetupStep[] = ['ssh-key', 'transfer'];

export type SetupReconcileState = {
  unconfirmed: boolean;
  canResumeDisable: boolean;
  targetVerified: boolean;
};

export type SetupReconcileDecision = boolean | 'resume';

export type SetupExecution = {
  check(): Promise<void>;
  pending(key: string): boolean;
  reconcile(key: string, target: string,
    readBack: (recorded: SetupRecordedWrites | null, state: SetupReconcileState) => Promise<SetupReconcileDecision> | SetupReconcileDecision): Promise<boolean>;
  commitDeferred?(key: string): Promise<void>;
  effect<T>(
    key: string,
    work: (writer: SetupWriter) => T | Promise<T>,
    target?: string,
    initialWritten?: readonly string[],
  ): Promise<T>;
  step<T>(name: SetupStep, items: readonly string[], work: (writer: SetupWriter) => T | Promise<T>,
    shouldRelease?: (error: unknown) => boolean): Promise<T>;
  finishSummary(save: (publishLocked: LockedPublication, receipt: string) => Promise<unknown>): Promise<void>;
};
type Receipt = {
  run: string;
  source: string;
  effects: { key: string; target?: string; result: 'pending' | 'returned' | 'unknown'; written?: string[] }[];
  settled: boolean;
};
type Ledger = { current: Receipt; interrupted?: Receipt; outstanding?: Receipt[] };

function stale(): never {
  throw createIpcError('SETUP_PLAN_EXPIRED', 'Read the other computer again before applying');
}

function digest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

function validate(value: Receipt) {
  const hash = (text: unknown) => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text);
  if (!value || typeof value.run !== 'string' || !/^[a-f0-9-]{36}$/.test(value.run) ||
      !hash(value.source) || typeof value.settled !== 'boolean' || !Array.isArray(value.effects) ||
      value.effects.some(item => !item || !hash(item.key) || (item.target !== undefined && !hash(item.target)) ||
        !['pending', 'returned', 'unknown'].includes(item.result) || (value.settled && item.result === 'pending') ||
        (item.written !== undefined && (!Array.isArray(item.written) || item.written.length > maxWritten ||
          item.written.some(name => !hash(name)))))) stale();
}

const maxBytes = 4 * 1024 * 1024;
const maxEffects = 8192;
const maxWritten = 1024;

function read(file: string) {
  return [file, file + '.bak'].map(name => {
    const stat = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes)) stale();
    const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const live = fs.fstatSync(fd, { bigint: true });
      if (live.dev !== stat.dev || live.ino !== stat.ino || live.nlink !== 1n || live.size !== stat.size) stale();
      const bytes = fs.readFileSync(fd, 'utf8');
      const ledger = JSON.parse(bytes) as Ledger;
      if (!ledger || typeof ledger !== 'object' ||
          (ledger.outstanding !== undefined && !Array.isArray(ledger.outstanding))) stale();
      const runs = [ledger.current, ...(ledger.outstanding ?? [])];
      if (ledger.interrupted !== undefined) runs.push(ledger.interrupted);
      for (const run of runs) validate(run);
      return { stamp: digest(bytes), runs };
    } catch {
      return stale();
    } finally {
      fs.closeSync(fd);
    }
  });
}

function collect(previous: ReturnType<typeof read>) {
  const receipts = new Map<string, Receipt>();
  for (const copy of previous) {
    for (const run of copy?.runs ?? []) {
      if (!run.effects.length) continue;
      const prior = receipts.get(run.run);
      if (prior && prior.source !== run.source) stale();
      if (!prior) {
        receipts.set(run.run, { ...run, effects: [...run.effects] });
        continue;
      }
      const identity = (entry: Receipt['effects'][number]) => entry.key + ':' + (entry.target ?? '');
      const known = new Set(prior.effects.map(identity));
      for (const entry of run.effects) {
        if (!known.has(identity(entry))) {
          known.add(identity(entry));
          prior.effects.push(entry);
          if (entry.result === 'pending') prior.settled = false;
        }
      }
    }
  }
  return [...receipts.values()];
}

const SUMMARY = digest('summary');

function settleSummaries(history: Receipt[], landed: string | null) {
  const receipt = landed === null ? null : digest(landed);
  for (const old of history) {
    const summaries = old.effects.filter(entry => entry.key === SUMMARY && entry.result !== 'returned' && entry.target !== undefined);
    if (!summaries.length) continue;
    const confirmed = summaries.some(entry => entry.target === receipt && receipt === digest(old.run));
    old.effects = old.effects.filter(entry => !summaries.includes(entry));
    if (confirmed) {
      old.effects.push({ key: SUMMARY, target: receipt!, result: 'returned' });
      if (!old.effects.some(entry => entry.result === 'pending')) old.settled = true;
    }
  }
}

export type SetupExecutionMark = { stamp: string; backup: string | null; run: string | null; quiet: boolean; settled: string | null };

export function readSetupExecutionMark(root: string): SetupExecutionMark {
  const [main, backup] = read(path.join(root, 'setup-migration-apply.json'));
  const current = main?.runs[0];
  const summarized = !!current?.settled && !current.effects.some(entry => entry.result === 'pending') &&
    current.effects.some(entry => entry.key === SUMMARY && entry.result === 'returned' && entry.target === digest(current.run));
  return {
    stamp: (main?.stamp ?? '') + ':' + (backup?.stamp ?? ''),
    backup: backup?.stamp ?? null,
    run: current?.run ?? null,
    quiet: !!current && !current.effects.length,
    settled: summarized ? current.run : null,
  };
}

function blocked(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Check the previous migration result before retrying');
}

export async function captureSetupExecution(root: () => string, current: () => void,
  readSummaryReceipt?: () => string | null, writer?: () => void) {
  current();
  const directory = root();
  const file = path.join(directory, 'setup-migration-apply.json');
  let original = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  let canonical = original && fs.realpathSync.native(directory);
  const guard = () => {
    current();
    if (directory !== root()) stale();
    const live = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (live && !live.isDirectory()) stale();
    if (original && (original.ino !== live?.ino || original.dev !== live.dev ||
        canonical !== fs.realpathSync.native(directory))) stale();
  };
  const exclusive = <T>(run: () => Promise<T>) => withSecurityBoundaryLock(
    file + '.lock', { label: 'setup-apply', beforeAttempt: guard, waitMs: 0 }, async lock => {
      guard();
      if (!lock.held) throw createIpcError('PRECONDITION_FAILED', 'Migration is in progress');
      writer?.();
      return run();
    });
  guard();
  const snapshot = read(file);
  const previous = snapshot.some(copy => copy && !copy.runs[0].settled)
    ? await exclusive(async () => read(file)) : snapshot;
  guard();
  return async function execute<T>(source: string, authorize: () => Promise<SetupCheck>,
    work: (execution: SetupExecution) => Promise<T>): Promise<T> {
    guard();
    if (!original) {
      fs.mkdirSync(directory, { recursive: true });
      original = fs.lstatSync(directory, { bigint: true });
      canonical = fs.realpathSync.native(directory);
      guard();
    }
    const answer = await exclusive(async () => {
      const stamps = (copies: typeof previous) => copies.map(copy => copy?.stamp).join(':');
      let expectedFiles = stamps(previous);
      const unchanged = () => {
        guard();
        if (stamps(read(file)) !== expectedFiles) stale();
      };
      unchanged();
      const verify = await authorize();
      let invalid = false;
      const check: SetupCheck = async (finish, phase) => {
        if (invalid) stale();
        try {
          guard();
          await verify(finish, phase);
          guard();
        } catch (error) {
          invalid = true;
          throw error;
        }
      };
      const run: Receipt = { run: randomUUID(), source: digest(source), effects: [], settled: false };
      const history = collect(previous);
      const matches = (key: string) => {
        const keys = new Set([digest(key), digest('disable:' + key)]);
        return history.filter(old => old.source === run.source).flatMap(old =>
          old.effects.filter(entry => keys.has(entry.key)));
      };
      const stepKey = (name: SetupStep, item: string) => name + '|' + item;
      const unconfirmed = (key: string) => {
        const id = digest(key);
        return history.filter(old => old.source === run.source).flatMap(old =>
          old.effects.filter(entry => entry.key === id && (!old.settled || entry.result !== 'returned')));
      };
      const unconfirmedSteps = (item: string) => steps.flatMap(name => unconfirmed(stepKey(name, item)));
      let merging = !!previous[1];
      const publish = () => {
        if (invalid) stale();
        try {
          unchanged();
          writer?.();
          const [interrupted, ...rest] = history.filter(old => old.effects.length);
          const ledger: Ledger = { current: run, interrupted, outstanding: rest.length ? rest : undefined };
          const bytes = JSON.stringify(ledger);
          const count = history.reduce((n, old) => n + old.effects.length, run.effects.length);
          if (count > maxEffects || Buffer.byteLength(bytes) + 1 > maxBytes) blocked();
          if (merging) {
            const temp = stageExclusiveFileSync(file, bytes, 0o600);
            const created = fs.lstatSync(temp, { bigint: true });
            try {
              renameSyncWithRetry(temp, file, true, unchanged);
              merging = false;
            } catch (error) {
              const live = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
              if (live?.ino === created.ino && live.dev === created.dev && live.nlink === 1n) fs.unlinkSync(temp);
              throw error;
            }
          } else {
            atomicWriteFileSync(file, bytes, { beforeWrite: guard, durable: true });
          }
          const saved = read(file);
          if (saved[0]?.stamp !== digest(bytes) || (saved[1] && saved[1].stamp !== previous[1]?.stamp)) stale();
          expectedFiles = stamps(saved);
        } catch (error) {
          invalid = true;
          throw error;
        }
      };
      await check();
      if (readSummaryReceipt) settleSummaries(history, readSummaryReceipt());
      publish();
      let open = true;
      let finished = false;
      const deferred = new Map<string, Set<Receipt['effects'][number]>>();
      const reserve = async (
        keys: readonly string[],
        previous: (key: string) => Receipt['effects'],
        target?: string,
        initialWritten?: readonly string[],
      ) => {
        await execution.check();
        const ids = keys.map(digest);
        const deferredBase = keys.length === 1 && keys[0].startsWith('disable:')
          ? keys[0].slice('disable:'.length) : null;
        const deferredEntries = deferredBase ? deferred.get(deferredBase) : undefined;
        const hasUnexpectedPrior = keys.some(key => {
          const prior = previous(key);
          return deferredEntries ? prior.some(entry => !deferredEntries.has(entry)) : prior.length > 0;
        });
        if (!ids.length || new Set(ids).size !== ids.length || hasUnexpectedPrior ||
            run.effects.some(entry => ids.includes(entry.key))) blocked();
        if (deferredEntries && deferredBase) {
          for (const old of history) old.effects = old.effects.filter(entry => !deferredEntries.has(entry));
          deferred.delete(deferredBase);
        }
        if (initialWritten && initialWritten.length > maxWritten) stale();
        const written = initialWritten?.length ? [...new Set(initialWritten.map(digest))].sort() : undefined;
        const entries = ids.map(id => {
          const entry: Receipt['effects'][number] = { key: id, result: 'pending' };
          if (target !== undefined) entry.target = digest(target);
          if (written) entry.written = written;
          return entry;
        });
        run.effects.push(...entries);
        publish();
        return entries;
      };
      const perform = async <T>(
        entries: Receipt['effects'],
        task: (writer: SetupWriter) => T | Promise<T>,
        shouldRelease?: (error: unknown) => boolean,
      ) => {
        await execution.check();
        unchanged();
        let active = true;
        let published = false;
        const assertCurrent = () => {
          if (!active || !open || invalid || finished) stale();
          guard();
        };
        const recheck = async () => {
          assertCurrent();
          await execution.check();
          assertCurrent();
          unchanged();
        };
        const settle = async (result: 'returned' | 'unknown') => {
          active = false;
          await execution.check();
          for (const entry of entries) entry.result = result;
          publish();
        };
        try {
          const value = await task({
            assertCurrent,
            check: recheck,
            recordWritten(names) {
              assertCurrent();
              if (names.length > maxWritten) stale();
              const written = [...new Set(names.map(digest))].sort();
              for (const entry of entries) entry.written = written;
            },
            async publishLocked(commit) {
              assertCurrent();
              if (published) stale();
              published = true;
              let completed = false;
              await check(() => {
                assertCurrent();
                if (completed) stale();
                unchanged();
                commit();
                completed = true;
              }, 'item');
              if (!completed) stale();
            },
          });
          await settle('returned');
          return value;
        } catch (error) {
          if (shouldRelease?.(error)) {
            active = false;
            await execution.check();
            const released = new Set(entries);
            run.effects = run.effects.filter(entry => !released.has(entry));
            publish();
          } else {
            await settle('unknown');
          }
          throw error;
        }
      };
      const execution: SetupExecution = {
        check: async () => {
          if (!open || finished) stale();
          await check();
          if (!open || finished) stale();
        },
        pending: key => matches(key).length > 0 || unconfirmedSteps(key).length > 0,
        async reconcile(key, target, readBack) {
          const itemMatches = matches(key);
          const stepMatches = unconfirmedSteps(key);
          const pending = new Set([...itemMatches, ...stepMatches]);
          if (!pending.size) return false;
          const expected = digest(target);
          if ([...pending].some(entry => entry.target !== undefined && entry.target !== expected)) blocked();
          await execution.check();
          const itemId = digest(key);
          const disableId = digest('disable:' + key);
          const installConfirmed = itemMatches.some(entry => entry.key === itemId && entry.result === 'returned');
          const disableReturned = itemMatches.some(entry => entry.key === disableId && entry.result === 'returned');
          const hasUnresolvedStep = stepMatches.some(entry => entry.result !== 'returned');
          const itemSet = new Set(itemMatches);
          const itemUnconfirmed = history.some(old =>
            old.source === run.source && old.effects.some(entry =>
              itemSet.has(entry) && (!old.settled || entry.result !== 'returned')));
          const disableUnconfirmed = history.some(old =>
            old.source === run.source && old.effects.some(entry =>
              entry.key === disableId && itemSet.has(entry) && (!old.settled || entry.result !== 'returned')));
          const unconfirmed = !disableReturned && history.some(old =>
            old.source === run.source && old.effects.some(entry =>
              pending.has(entry) && (!old.settled || entry.result !== 'returned')));
          const canResumeDisable =
            (installConfirmed || disableUnconfirmed) && !disableReturned && !hasUnresolvedStep && itemUnconfirmed;
          const targetVerified = [...pending].every(entry => entry.target !== undefined);
          const recorded = itemMatches.length > 0 && itemMatches.every(entry => entry.written)
            ? new Set(itemMatches.flatMap(entry => entry.written!)) : null;
          const decision = await readBack(
            recorded && { has: name => recorded.has(digest(name)) },
            { unconfirmed, canResumeDisable, targetVerified },
          );
          await execution.check();
          if (decision !== true && decision !== 'resume') blocked();
          if (decision === 'resume') {
            deferred.set(key, pending);
            return true;
          }
          for (const old of history) old.effects = old.effects.filter(entry => !pending.has(entry));
          publish();
          return true;
        },
        async commitDeferred(key) {
          const pending = deferred.get(key);
          if (!pending) return;
          await execution.check();
          for (const old of history) old.effects = old.effects.filter(entry => !pending.has(entry));
          deferred.delete(key);
          publish();
        },
        async finishSummary(save) {
          const [entry] = await reserve(['summary'], () => [], run.run);
          let available = true;
          try {
            await save(async commit => {
              if (!available || !open || finished) stale();
              available = false;
              await check(() => {
                if (!open || finished || invalid) stale();
                unchanged();
                commit();
                entry.result = 'returned';
                run.settled = true;
                publish();
                finished = true;
              });
            }, run.run);
            if (!finished) stale();
          } finally {
            available = false;
          }
        },
        async effect(key, task, target, initialWritten) {
          return perform(await reserve([key], matches, target, initialWritten), task);
        },
        async step(name, items, task, shouldRelease) {
          return perform(await reserve(items.map(item => stepKey(name, item)), unconfirmed), task, shouldRelease);
        },
      };
      let result: T;
      try {
        result = await work(execution);
      } finally {
        open = false;
      }
      if (!finished || invalid) stale();
      return result;
    });
    guard();
    return answer;
  };
}
