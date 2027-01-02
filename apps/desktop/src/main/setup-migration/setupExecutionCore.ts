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
export type SetupRecordedWrites = { settled: boolean; has(name: string): boolean };
export type SetupReconcileState = { targetVerified: boolean };
export type SetupReadBack = (
  recorded: SetupRecordedWrites | null,
  state?: SetupReconcileState,
) => boolean | 'resume' | Promise<boolean | 'resume'>;

export type SetupStep = 'ssh-key' | 'transfer';
const steps: readonly SetupStep[] = ['ssh-key', 'transfer'];

export type SetupExecution = {
  check(): Promise<void>;
  pending(key: string): boolean;
  importedAwaitingDisable(key: string): boolean;
  reconcile(key: string, target: string, readBack: SetupReadBack): Promise<boolean>;
  commitDeferred?(key: string): Promise<void>;
  resume(key: string, absent: () => Promise<boolean>): Promise<boolean>;
  effect<T>(key: string, work: (writer: SetupWriter) => T | Promise<T>, target?: string): Promise<T>;
  step<T>(
    name: SetupStep,
    items: readonly string[],
    work: (writer: SetupWriter) => T | Promise<T>,
    shouldRelease?: (error: unknown) => boolean,
  ): Promise<T>;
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
const batchOf = (run: string) => digest('local-skill-batch|' + run);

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

export type SetupExecutionMark = { stamp: string; backup: string | null; run: string | null; interrupted: boolean; settled: string | null };

export function readSetupExecutionMark(root: string): SetupExecutionMark {
  const [main, backup] = read(path.join(root, 'setup-migration-apply.json'));
  const current = main?.runs[0];
  const summarized = !!current?.settled && !current.effects.some(entry => entry.result === 'pending') &&
    current.effects.some(entry => entry.key === SUMMARY && entry.result === 'returned' && entry.target === digest(current.run));
  return {
    stamp: (main?.stamp ?? '') + ':' + (backup?.stamp ?? ''),
    backup: backup?.stamp ?? null,
    run: current?.run ?? null,
    interrupted: !!current && !current.settled && current.effects.every(entry => entry.key !== SUMMARY && entry.result === 'returned'),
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
      type Effect = Receipt['effects'][number];
      const replacements = new Map<string, { target: string; entries: Set<Effect> }>();
      const reserve = async (keys: readonly string[], previous: (key: string) => Effect[], target?: string) => {
        await execution.check();
        const ids = keys.map(digest);
        const replacement = keys.length === 1 ? replacements.get(keys[0]) : undefined;
        if (replacement && replacement.target !== target) blocked();
        if (!ids.length || new Set(ids).size !== ids.length ||
            keys.some(key => previous(key).some(entry => !replacement?.entries.has(entry))) ||
            run.effects.some(entry => ids.includes(entry.key))) blocked();
        const entries = ids.map(id => {
          const entry: Receipt['effects'][number] = { key: id, result: 'pending' };
          if (target !== undefined) entry.target = digest(target);
          return entry;
        });
        if (replacement) {
          const prior = [...replacement.entries].every(entry => entry.written)
            ? [...new Set([...replacement.entries].flatMap(entry => entry.written!))].sort() : undefined;
          for (const old of history) old.effects = old.effects.filter(entry => !replacement.entries.has(entry));
          replacements.delete(keys[0]);
          if (prior) for (const entry of entries) entry.written = prior;
        }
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
        importedAwaitingDisable(key) {
          const own = digest(key);
          const disable = digest('disable:' + key);
          const transfer = digest(stepKey('transfer', key));
          const openEntries = matches(key);
          if (!openEntries.length || unconfirmedSteps(key).length) return false;
          if (openEntries.some(entry => entry.key === disable && entry.result === 'returned')) return false;
          if (openEntries.some(entry => entry.key === own && entry.result !== 'returned')) return false;
          const hasDisableAttempt = openEntries.some(entry => entry.key === disable && entry.result !== 'returned');
          if (hasDisableAttempt) {
            return openEntries.every(entry => entry.key === own || entry.key === disable);
          }
          const ownReturned = openEntries.some(entry => entry.key === own && entry.result === 'returned');
          const batchTransferReturned = history.some(old => old.source === run.source && old.settled &&
            old.effects.some(entry => entry.key === transfer && entry.result === 'returned') &&
            old.effects.some(mark => mark.key === batchOf(old.run) && mark.result === 'returned'));
          return (ownReturned || batchTransferReturned) &&
            history.some(old => old.source === run.source && !old.settled && old.effects.some(entry => openEntries.includes(entry)));
        },
        async resume(key, absent) {
          const transfer = digest(stepKey('transfer', key));
          const open = unconfirmedSteps(key);
          const proven = (entry: Receipt['effects'][number]) => entry.key === transfer && entry.result === 'returned' &&
            history.some(old => old.source === run.source && old.effects.includes(entry) &&
              old.effects.some(mark => mark.key === batchOf(old.run) && mark.result === 'returned'));
          if (matches(key).length || !open.length || !open.every(proven)) return false;
          await execution.check();
          unchanged();
          const missing = await absent();
          await execution.check();
          if (missing !== true) return false;
          for (const old of history) old.effects = old.effects.filter(entry => !open.includes(entry));
          publish();
          return true;
        },
        async reconcile(key, target, readBack) {
          const pending = new Set([...matches(key), ...unconfirmedSteps(key)]);
          if (!pending.size) return false;
          const expected = digest(target);
          if ([...pending].some(entry => entry.target !== undefined && entry.target !== expected)) blocked();
          await execution.check();
          const targetVerified = [...pending].every(entry => entry.target !== undefined);
          const recorded = [...pending].every(entry => entry.result !== 'pending' && entry.written)
            ? new Set([...pending].flatMap(entry => entry.written!)) : null;
          const confirmed = await readBack(recorded && {
            settled: history.every(old => old.effects.every(entry =>
              !pending.has(entry) || (old.settled && entry.result === 'returned' && entry.target === expected))),
            has: name => recorded.has(digest(name)),
          }, { targetVerified });
          await execution.check();
          if (confirmed === 'resume') {
            if (key.startsWith('settings:')) {
              if (!recorded || [...pending].some(entry => entry.key !== digest(key) || entry.target !== expected)) blocked();
              replacements.set(key, { target, entries: pending });
              return true;
            }
            if ((key.startsWith('skill:') || key.startsWith('plugin:')) && execution.importedAwaitingDisable(key)) {
              replacements.set('disable:' + key, { target, entries: pending });
              return true;
            }
            blocked();
          }
          if (confirmed !== true) blocked();
          for (const old of history) old.effects = old.effects.filter(entry => !pending.has(entry));
          publish();
          return true;
        },
        async commitDeferred(key) {
          const replacement = replacements.get(key);
          if (!replacement) return;
          await execution.check();
          for (const old of history) old.effects = old.effects.filter(entry => !replacement.entries.has(entry));
          replacements.delete(key);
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
        async effect(key, task, target) {
          return perform(await reserve([key], matches, target), task);
        },
        async step(name, items, task, shouldRelease) {
          const keys = items.map(item => stepKey(name, item));
          if (name === 'transfer' && items.length && items.every(item => item.startsWith('skill:'))) keys.push('local-skill-batch|' + run.run);
          return perform(await reserve(keys, unconfirmed), task, shouldRelease);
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
