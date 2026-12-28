import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digestHistoryBytes, type BoundHistoryRoot } from './workspaceHistoryWriteCore.js';

export interface HistoryPathChange {
  path: string;
  before: string | null;
  after: string | null;
}

interface ApplyInput {
  workspace: BoundHistoryRoot;
  records: BoundHistoryRoot;
  record: string;
  direction: 'undo' | 'reapply';
  detailDigest: string;
  assertCurrent(): void;
  prepare(): HistoryPathChange[];
  apply(beforeSend: () => void): Promise<void>;
  publish(beforeRename: () => void): Promise<void>;
}

type ApplyIntent = {
  operation: string;
  direction: ApplyInput['direction'];
  detailDigest: string;
  roots: string[][];
  recordRoot: string[][];
  paths: HistoryPathChange[];
  completed: boolean;
};

const operations = new Map<string, Promise<unknown>>();

export async function applyHistoryPatch(input: ApplyInput) {
  const previous = operations.get(input.workspace.key);
  const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(() => apply(input));
  operations.set(input.workspace.key, operation);
  try { return await operation; }
  finally { if (operations.get(input.workspace.key) === operation) operations.delete(input.workspace.key); }
}

async function apply(input: ApplyInput) {
  const check = () => { input.assertCurrent(); input.records.check(); input.workspace.check(); };
  check();
  const saved = input.records.read(input.record);
  let intent: ApplyIntent | undefined = saved ? JSON.parse(saved.toString('utf8')) : undefined;
  if (saved && (!intent || typeof intent.completed !== 'boolean' || typeof intent.operation !== 'string' ||
      !['undo', 'reapply'].includes(intent.direction) || !Array.isArray(intent.paths) ||
      !Array.isArray(intent.roots) || !intent.paths.every(entry => entry && typeof entry.path === 'string' &&
        [entry.before, entry.after].every(hash => hash === null || typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))))
    throw new Error('Invalid change operation');
  if (!intent || intent.completed && intent.direction !== input.direction) {
    const paths = input.prepare();
    intent = { operation: randomUUID(), detailDigest: input.detailDigest, direction: input.direction,
      roots: input.workspace.identities(), recordRoot: input.records.identities(), paths, completed: false };
    input.records.publish(input.record, intent, check);
  }
  if (!isDeepStrictEqual(intent.recordRoot, input.records.identities())) throw new Error('History record directory changed');
  if (intent.direction !== input.direction || intent.detailDigest !== input.detailDigest)
    throw new Error('Workspace change requires reconciliation');
  function observe() {
    return intent!.paths.map(entry => {
      const bytes = input.workspace.read(entry.path);
      return bytes === null ? null : digestHistoryBytes(bytes);
    });
  }
  const retained = input.workspace.verifyOperationParents(intent.roots, intent.paths);
  const current = observe();
  const matches = (state: 'before' | 'after', values: (string | null)[]) =>
    intent!.paths.length > 0 && intent!.paths.every((entry, i) => entry[state] === values[i]);
  let changed = false;
  if (!matches('after', current)) {
    if (intent.completed || !matches('before', current)) throw new Error('Workspace change requires reconciliation');
    const beforeSend = () => {
      check();
      if (!matches('before', observe())) throw new Error('Workspace changed before applying patch');
    };
    if (retained.length) check();
    await input.workspace.withRetainedParents(retained, () => input.apply(beforeSend));
    changed = true;
  }
  const beforeRename = () => {
    check();
    if (!matches('after', observe())) throw new Error('Workspace change requires reconciliation');
  };
  beforeRename();
  await input.publish(beforeRename);
  input.records.publish(input.record, { ...intent, completed: true }, beforeRename);
  return changed;
}
