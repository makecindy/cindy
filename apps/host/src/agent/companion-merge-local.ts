import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { renamedEntry } from '../../../desktop/src/main/companion-cloud/merge.js';
import { COMPANION_HISTORY_CLIENT_PREFIX } from '../../../desktop/src/main/companion-cloud/mirror.js';

const APPLICATION_ID = 0x434d4c31;
const MAX_OPERATIONS = 128;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const SETTLEMENT_RETRY_DELAYS = [15, 30, 60, 120, 240, 480, 960];

export interface MergeInstallation {
  actorId: string;
  installationId: string;
}
type Installation = MergeInstallation;
interface Selection {
  keep: Installation & { sessionId: string };
  sources: readonly Installation[];
}
interface Start extends Selection {
  intentId: string;
}
export interface MergeCoordinationIntent extends Start {
  homeDeviceId: string;
  operationId?: string;
}
export type MergeCoordinationRequest = MergeCoordinationIntent & { operationId: string };
export interface MergeRetirementProgress {
  source: Installation;
  request: 'not-dispatched' | 'accepted' | 'rejected' | 'RESULT_UNKNOWN';
  observed: 'not-checked' | 'enabled' | 'disabled';
  attribution: 'unproven';
  sync?: Partial<Record<'initial' | 'recheck', 'local' | 'flushed' | 'cloud-snapshot'>>;
}
export interface MergeCoordinationProgress {
  outcome: 'RESULT_UNKNOWN' | 'stopped' | 'completed';
  sources: MergeRetirementProgress[];
  imported?: Omit<import('../../../desktop/src/main/companion-cloud/merge.js').CompanionMergeSummary, 'merged'>;
  refusal?: 'BUSY';
}
type CoordinationRole = 'caller' | 'executor';
interface CoordinationRow extends OperationRow {
  home: string;
  role: CoordinationRole;
  progress: string;
}
interface Scope {
  ownerId: string;
  ownerGeneration: number;
  databaseIdentity: object;
  holdGeneration: number;
}
interface Ports {
  database: Database.Database;
  readScope(): Scope | null;
  assertWritable(): void;
  waitForSettlementRetry?(delayMs: number): Promise<void>;
}

interface PendingSettlement {
  authorize(): void;
  attempt(admit?: () => void): void;
}

function trySettlement(write: () => void) {
  try { write(); return true; }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string' || (code !== 'SQLITE_BUSY' && !code.startsWith('SQLITE_BUSY_'))) throw error;
    return false;
  }
}

type Entry =
  | { kind: 'memory'; id: string; name: string; text: string }
  | { kind: 'attachment'; id: string; bytes: Buffer }
  | { kind: 'message'; id: string; role: 'user' | 'assistant'; createdAt: number; text: string; removed?: boolean };

interface Step {
  operationId: string;
  source: Installation;
  stepId: string;
}
interface Batch extends Step {
  entries: readonly Entry[];
}
interface OperationRow {
  id: string;
  intentId: string;
  selection: string;
}
interface ReceiptRow {
  input: string | null;
  receipt: string;
}
type OperationStepRow = Pick<OperationRow, 'id' | 'intentId'> & (
  | { source: string; stepId: string; receipt: string }
  | { source: null; stepId: null; receipt: null }
);
interface ImportReceipt {
  status: 'committed';
  memories: number;
  attachments: number;
  messages: number;
  renamed: string[];
}
type Receipt = ImportReceipt | { status: 'RESULT_UNKNOWN' };
interface EntryRow {
  body: Buffer;
  removed: number;
}
const SCHEMA = `
  CREATE TABLE merge_local_owner (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL);
  CREATE TABLE merge_local_operations (
    id TEXT PRIMARY KEY, intentId TEXT NOT NULL UNIQUE, selection TEXT NOT NULL
  );
  CREATE INDEX merge_local_selection ON merge_local_operations (selection);
  CREATE TABLE merge_local_receipts (
    operationId TEXT NOT NULL, source TEXT NOT NULL, stepId TEXT NOT NULL, input TEXT, receipt TEXT NOT NULL,
    PRIMARY KEY (operationId, source, stepId)
  );
  CREATE TABLE merge_local_entries (
    sessionId TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL, name TEXT NOT NULL, body BLOB NOT NULL,
    removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
    PRIMARY KEY (sessionId, kind, identity), UNIQUE (sessionId, kind, name)
  );
  CREATE TABLE merge_local_memory_aliases (
    sessionId TEXT NOT NULL, identity TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY (sessionId, identity)
  );
`;
const COORDINATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS merge_local_coordination (
    id TEXT PRIMARY KEY, target TEXT NOT NULL, home TEXT NOT NULL, role TEXT NOT NULL,
    active INTEGER NOT NULL, progress TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS merge_local_active_target ON merge_local_coordination (target)
    WHERE active = 1 AND role = 'executor';
`;

const fail = (code: string): never => { throw new Error(code); };
function identifier(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || value.includes('\0')) {
    fail('INVALID_MERGE_IDENTITY');
  }
  return value;
}

function installationKey(source: Installation): string {
  return JSON.stringify([identifier(source.actorId), identifier(source.installationId)]);
}

function normalize(selection: Selection) {
  if (!Array.isArray(selection.sources) || !selection.sources.length || selection.sources.length > 20) fail('INVALID_MERGE_SOURCES');
  const keep = {
    actorId: identifier(selection.keep.actorId),
    installationId: identifier(selection.keep.installationId),
    sessionId: identifier(selection.keep.sessionId),
  };
  const seen = new Set([keep.actorId]);
  const sources = selection.sources.map(source => {
    const actorId = identifier(source.actorId);
    if (seen.has(actorId)) fail('INVALID_MERGE_SOURCES');
    seen.add(actorId);
    return { actorId, installationId: identifier(source.installationId) };
  });
  return { keep, sources };
}

function selectionKey({ keep, sources }: Selection) {
  return JSON.stringify({ keep, sources: sources.toSorted((a, b) => a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0) });
}

function prepareBatch(entries: readonly Entry[]) {
  if (!entries.length || entries.length > 100) fail('INVALID_MERGE_BATCH');
  const digest = createHash('sha256');
  let total = 0;
  const keys = new Set<string>();
  const prepared = entries.map(entry => {
    const id = identifier(entry.id);
    const key = JSON.stringify([entry.kind, id]);
    if (keys.has(key)) fail('DUPLICATE_MERGE_ENTRY');
    keys.add(key);
    let body: Buffer;
    let name = id;
    if (entry.kind === 'attachment') {
      if (!Buffer.isBuffer(entry.bytes)) fail('INVALID_MERGE_ATTACHMENT');
      if (entry.bytes.length > MAX_ENTRY_BYTES) fail('MERGE_BATCH_TOO_LARGE');
      body = Buffer.from(entry.bytes);
    } else if (entry.kind === 'memory') {
      name = identifier(entry.name);
      if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') fail('INVALID_MERGE_NAME');
      body = Buffer.from(entry.text);
    } else {
      if (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0
        || (entry.role !== 'user' && entry.role !== 'assistant')) fail('INVALID_MERGE_MESSAGE');
      body = Buffer.from(JSON.stringify({ role: entry.role, createdAt: entry.createdAt, text: entry.text, removed: !!entry.removed }));
    }
    total += body.byteLength;
    if (body.length > MAX_ENTRY_BYTES || total > MAX_BATCH_BYTES) fail('MERGE_BATCH_TOO_LARGE');
    digest.update(JSON.stringify([key, name, body.byteLength])).update(body);
    return { id, kind: entry.kind, name, body, removed: entry.kind === 'message' && entry.removed === true };
  });
  return { input: digest.digest('hex'), entries: prepared };
}

export function createIsolatedCompanionMergeStore(ports: Ports) {
  const { database } = ports;
  const { ownerId, ownerGeneration, databaseIdentity } = ports.readScope() ?? fail('MERGE_OWNER_CHANGED');
  const owner = identifier(ownerId);
  const admissions = new WeakMap<object, number>();
  const pendingSettlements = new Set<PendingSettlement>();
  function checkOwner(): Scope {
    const now = ports.readScope();
    if (now?.ownerId !== owner || now.ownerGeneration !== ownerGeneration
      || now.databaseIdentity !== databaseIdentity) return fail('MERGE_OWNER_CHANGED');
    return now;
  }
  function checkWritable(hold: number) {
    if (checkOwner().holdGeneration !== hold) fail('MERGE_HOLD_CHANGED');
    ports.assertWritable();
  }
  const admittedHold = (admission: object) => admissions.get(admission) ?? fail('MERGE_ADMISSION_REQUIRED');
  function transaction<T>(check: () => void, run: () => T): T {
    check();
    if (database.inTransaction) fail('MERGE_NESTED_TRANSACTION');
    if (database.pragma('busy_timeout', { simple: true }) !== 0) fail('INVALID_MERGE_DATABASE_TIMEOUT');
    return database.transaction(() => {
      check();
      const result = run();
      check();
      return result;
    }).immediate();
  }
  const write = <T>(hold: number, run: () => T) => transaction(() => checkWritable(hold), run);
  function receiptCheck(authorize: () => void) {
    checkOwner();
    authorize();
  }
  async function withinBusyBudget(attempt: () => boolean) {
    if (attempt()) return true;
    for (const delay of SETTLEMENT_RETRY_DELAYS) {
      await (ports.waitForSettlementRetry ?? sleep)(delay);
      if (attempt()) return true;
    }
    return false;
  }
  async function settle(authorize: () => void, attempt: PendingSettlement['attempt']) {
    if (await withinBusyBudget(() => trySettlement(() => attempt()))) return true;
    pendingSettlements.add({ authorize, attempt });
    return false;
  }
  async function settlePending(admission: object) {
    const admit = () => checkWritable(admittedHold(admission));
    admit();
    for (const fact of [...pendingSettlements]) {
      if (!pendingSettlements.delete(fact)) continue;
      try { receiptCheck(fact.authorize); } catch { continue; }
      const settled = await withinBusyBudget(() => {
        try { admit(); } catch (error) { pendingSettlements.add(fact); throw error; }
        return trySettlement(() => fact.attempt(admit));
      });
      if (!settled) { pendingSettlements.add(fact); return; }
    }
  }
  function captureWriteAdmission() {
    const hold = checkOwner().holdGeneration;
    ports.assertWritable();
    const admission = {};
    admissions.set(admission, hold);
    return admission;
  }
  function ensureOwner() {
    if (database.pragma('application_id', { simple: true }) !== APPLICATION_ID) fail('INVALID_MERGE_DATABASE');
    if (!(database.prepare('SELECT 1 FROM merge_local_owner WHERE id = 1 AND owner = ?').get(owner))) {
      fail('MERGE_OWNER_CHANGED');
    }
  }
  function read<T>(query: () => T): T {
    checkOwner();
    ensureOwner();
    const result = query();
    checkOwner();
    return result;
  }
  const operation = (id: string) =>
    database.prepare<[string], OperationRow>('SELECT * FROM merge_local_operations WHERE id = ?').get(id);
  const findIntent = (intent: string) => database.prepare<[string], OperationRow>(
    'SELECT * FROM merge_local_operations WHERE intentId = ?',
  ).get(intent);
  function insertOperation(id: string, intent: string, selection: string) {
    const count = database.prepare<[], number>('SELECT count(*) FROM merge_local_operations').pluck().get() ?? 0;
    if (count >= MAX_OPERATIONS) fail('MERGE_OPERATION_LIMIT');
    database.prepare('INSERT INTO merge_local_operations VALUES (?, ?, ?)').run(id, intent, selection);
  }
  const coordination = (id: string) => database.prepare<[string], CoordinationRow>(`
    SELECT o.*, c.home, c.role, c.progress FROM merge_local_coordination AS c
    JOIN merge_local_operations AS o ON o.id = c.id WHERE c.id = ?
  `).get(id);
  function coordinationView(row: CoordinationRow) {
    const progress: MergeCoordinationProgress = JSON.parse(row.progress);
    const request: MergeCoordinationRequest = {
      keep: (JSON.parse(row.selection) as Selection).keep, sources: progress.sources.map(item => item.source),
      intentId: row.intentId, homeDeviceId: row.home, operationId: row.id,
    };
    return { request, progress, role: row.role };
  }
  function updateCoordination(id: string, role: CoordinationRole, update: (progress: MergeCoordinationProgress) => number) {
    ensureOwner();
    const row = coordination(identifier(id));
    if (!row || row.role !== role) return fail('MERGE_OPERATION_MISSING');
    const { progress } = coordinationView(row);
    const active = update(progress);
    database.prepare('UPDATE merge_local_coordination SET progress = ?, active = ? WHERE id = ?')
      .run(JSON.stringify(progress), active, id);
  }
  function coordinationClaim(start: MergeCoordinationIntent, role: CoordinationRole) {
    const selection = normalize(start);
    const key = selectionKey(selection);
    const intent = identifier(start.intentId);
    const home = identifier(start.homeDeviceId);
    const inputId = start.operationId === undefined ? undefined : identifier(start.operationId);
    const stored = findIntent(intent);
    if (stored && (stored.selection !== key || (inputId && stored.id !== inputId))) fail('MERGE_INTENT_CONFLICT');
    const id = stored?.id ?? inputId ?? randomUUID();
    if (!stored && inputId && operation(inputId)) fail('MERGE_INTENT_CONFLICT');
    const previous = coordination(id);
    if (previous && (previous.home !== home || previous.role !== role)) fail('MERGE_INTENT_CONFLICT');
    return { selection, key, intent, home, id, stored, previous };
  }
  function stepRow(operationId: string, source: string, stepId: string) {
    return database.prepare<[string, string, string], ReceiptRow>(
      'SELECT input, receipt FROM merge_local_receipts WHERE operationId = ? AND source = ? AND stepId = ?',
    ).get(operationId, source, stepId);
  }
  function writeStep(
    step: Step, admission: object, input: string | null, apply: (target: Selection['keep'], actorId: string) => Receipt,
  ): Receipt {
    const hold = admittedHold(admission);
    const operationId = identifier(step.operationId);
    const source = installationKey(step.source);
    const stepId = identifier(step.stepId);
    return write(hold, () => {
      ensureOwner();
      const row = operation(operationId) ?? fail('MERGE_OPERATION_MISSING');
      const { keep, sources } = JSON.parse(row.selection) as Selection;
      const installation = sources.find(candidate => installationKey(candidate) === source) ?? fail('MERGE_SOURCE_CHANGED');
      const previous = stepRow(operationId, source, stepId);
      if (previous) {
        const receipt: Receipt = JSON.parse(previous.receipt);
        if (receipt.status === 'RESULT_UNKNOWN' || input === null) return receipt;
        if (previous.input !== input) fail('MERGE_STEP_CONFLICT');
        return receipt;
      }
      const receipt = apply(keep, installation.actorId);
      database.prepare('INSERT INTO merge_local_receipts VALUES (?, ?, ?, ?, ?)')
        .run(row.id, source, stepId, input, JSON.stringify(receipt));
      return receipt;
    });
  }

  return {
    initialize() {
      write(checkOwner().holdGeneration, () => {
        const application = database.pragma('application_id', { simple: true });
        if (application === APPLICATION_ID) {
          ensureOwner();
          database.exec(COORDINATION_SCHEMA);
          return;
        }
        if (application !== 0 || database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          fail('INVALID_MERGE_DATABASE');
        }
        database.exec(SCHEMA);
        database.exec(COORDINATION_SCHEMA);
        database.prepare('INSERT INTO merge_local_owner VALUES (1, ?)').run(owner);
        database.pragma(`application_id = ${APPLICATION_ID}`);
      });
    },
    begin(start: Start): string {
      const hold = checkOwner().holdGeneration;
      const selection = selectionKey(normalize(start));
      const intent = identifier(start.intentId);
      return write(hold, () => {
        ensureOwner();
        const previous = findIntent(intent);
        if (previous) {
          if (previous.selection !== selection) fail('MERGE_INTENT_CONFLICT');
          return previous.id;
        }
        const id = randomUUID();
        insertOperation(id, intent, selection);
        return id;
      });
    },
    find(selection: Selection) {
      const key = selectionKey(normalize(selection));
      return read(() => database.prepare<[string], Pick<OperationRow, 'id' | 'intentId'>>(
        'SELECT id, intentId FROM merge_local_operations WHERE selection = ? ORDER BY rowid',
      ).all(key));
    },
    readOperation(operationId: string) {
      return read(() => {
        const rows = database.prepare<[string], OperationStepRow>(`
          SELECT operations.id, operations.intentId, receipts.source, receipts.stepId, receipts.receipt
          FROM merge_local_operations AS operations
          LEFT JOIN merge_local_receipts AS receipts ON receipts.operationId = operations.id
          WHERE operations.id = ?
          ORDER BY receipts.source, receipts.stepId
        `).all(identifier(operationId));
        const operation = rows[0];
        if (!operation) return undefined;
        const stats: Omit<ImportReceipt, 'status'> = { memories: 0, attachments: 0, messages: 0, renamed: [] };
        const pending: Array<Omit<Step, 'operationId'>> = [];
        const steps: Array<Omit<Step, 'operationId'> & { receipt: Receipt }> = [];
        for (const row of rows) {
          if (row.source === null) continue;
          const [actorId, installationId]: [string, string] = JSON.parse(row.source);
          const step = { source: { actorId, installationId }, stepId: row.stepId };
          const receipt: Receipt = JSON.parse(row.receipt);
          steps.push({ ...step, receipt });
          if (receipt.status === 'RESULT_UNKNOWN') {
            pending.push(step);
          } else {
            stats.memories += receipt.memories;
            stats.attachments += receipt.attachments;
            stats.messages += receipt.messages;
            stats.renamed.push(...receipt.renamed);
          }
        }
        return { id: operation.id, intentId: operation.intentId, steps, stats, pending };
      });
    },
    receipt(step: Step): Receipt | undefined {
      return read(() => {
        const row = stepRow(identifier(step.operationId), installationKey(step.source), identifier(step.stepId));
        return row && JSON.parse(row.receipt);
      });
    },
    captureWriteAdmission,
    assertWriteAdmission(admission: object) {
      checkWritable(admittedHold(admission));
    },
    findCoordination(start: MergeCoordinationIntent, role: CoordinationRole) {
      return read(() => {
        const { previous } = coordinationClaim(start, role);
        return previous && coordinationView(previous);
      });
    },
    readCoordination(operationId: string) {
      return read(() => {
        const row = coordination(identifier(operationId));
        return row && coordinationView(row);
      });
    },
    registerCoordination(start: MergeCoordinationIntent, role: CoordinationRole, admission: object) {
      return write(admittedHold(admission), () => {
        ensureOwner();
        const { id, home, selection, intent, key, stored, previous } = coordinationClaim(start, role);
        if (previous) return { created: false, ...coordinationView(previous) };
        const target = installationKey(selection.keep);
        if (role === 'executor') {
          database.prepare(`UPDATE merge_local_coordination SET active = 0
            WHERE target = ? AND active = 1 AND role = 'executor' AND json_extract(progress, '$.outcome') = 'stopped'`).run(target);
          if (database.prepare("SELECT 1 FROM merge_local_coordination WHERE target = ? AND active = 1 AND role = 'executor'")
            .get(target)) fail('MERGE_TARGET_BUSY');
        }
        if (!stored) insertOperation(id, intent, key);
        const initial: MergeCoordinationProgress = {
          outcome: 'RESULT_UNKNOWN', sources: selection.sources.map(source => ({
            source, request: 'not-dispatched', observed: 'not-checked', attribution: 'unproven',
          })),
        };
        database.prepare('INSERT INTO merge_local_coordination VALUES (?, ?, ?, ?, 1, ?)')
          .run(id, target, home, role, JSON.stringify(initial));
        return { created: true, ...coordinationView(coordination(id)!) };
      });
    },
    saveCoordination(operationId: string, progress: MergeCoordinationProgress, admission: object) {
      write(admittedHold(admission), () => {
        ensureOwner();
        const changed = database.prepare("UPDATE merge_local_coordination SET progress = ?, active = ? WHERE id = ? AND role = 'executor' AND active = 1")
          .run(JSON.stringify(progress), progress.outcome === 'RESULT_UNKNOWN' ? 1 : 0, identifier(operationId));
        if (!changed.changes) fail('MERGE_OPERATION_MISSING');
      });
    },
    settlePending,
    recoverSettlements: async () => settlePending(captureWriteAdmission()),
    assertReceiptAccess: receiptCheck,
    stopCoordination(operationId: string, authorize: () => void, isHeld: () => boolean) {
      return settle(authorize, admit => {
        const hold = checkOwner().holdGeneration;
        const deferRelease = isHeld();
        transaction(() => {
          receiptCheck(authorize);
          admit?.();
          if (!deferRelease) checkWritable(hold);
        }, () => updateCoordination(operationId, 'executor', progress => {
          if (progress.outcome !== 'RESULT_UNKNOWN' || progress.sources.some(item => item.request === 'RESULT_UNKNOWN')) {
            fail('MERGE_OPERATION_NOT_STOPPABLE');
          }
          progress.outcome = 'stopped';
          return deferRelease ? 1 : 0;
        }));
      });
    },
    settleRetirement(operationId: string, source: Installation, result: 'accepted' | 'rejected', authorize: () => void) {
      return settle(authorize, admit =>
        transaction(() => { receiptCheck(authorize); admit?.(); }, () => updateCoordination(operationId, 'executor', progress => {
          const item = progress.sources.find(item => installationKey(item.source) === installationKey(source));
          if (progress.outcome !== 'RESULT_UNKNOWN' || item?.request !== 'RESULT_UNKNOWN') return fail('MERGE_RETIREMENT_NOT_PENDING');
          item.request = result;
          if (admit && progress.sources.every(entry => entry.request !== 'RESULT_UNKNOWN')) {
            progress.outcome = 'stopped';
          }
          return 1;
        })));
    },
    rememberBusy(operationId: string, authorize: () => void) {
      return settle(authorize, admit =>
        transaction(() => { receiptCheck(authorize); admit?.(); }, () => updateCoordination(operationId, 'caller', progress => {
          progress.refusal = 'BUSY';
          return 0;
        })));
    },
    rememberUnknown(step: Step, admission: object) {
      return writeStep(step, admission, null, () => ({ status: 'RESULT_UNKNOWN' }));
    },
    importLocal(batch: Batch, admission: object): Receipt {
      const prepared = prepareBatch(batch.entries);
      const source = installationKey(batch.source);
      return writeStep(batch, admission, prepared.input, ({ sessionId }, actorId) => {
        const findName = database.prepare<[string, string, string], EntryRow>(
          'SELECT body, removed FROM merge_local_entries WHERE sessionId = ? AND kind = ? AND name = ?',
        );
        const findIdentity = database.prepare<[string, string, string], EntryRow>(
          'SELECT body, removed FROM merge_local_entries WHERE sessionId = ? AND kind = ? AND identity = ?',
        );
        const findAlias = database.prepare<[string, string], { name: string }>(
          'SELECT name FROM merge_local_memory_aliases WHERE sessionId = ? AND identity = ?',
        );
        const addAlias = database.prepare('INSERT INTO merge_local_memory_aliases VALUES (?, ?, ?)');
        const hide = database.prepare(
          "UPDATE merge_local_entries SET removed = 1 WHERE sessionId = ? AND kind = 'message' AND identity = ?",
        );
        const add = database.prepare('INSERT INTO merge_local_entries VALUES (?, ?, ?, ?, ?, ?)');
        const receipt: ImportReceipt = { status: 'committed', memories: 0, attachments: 0, messages: 0, renamed: [] };
        for (const entry of prepared.entries) {
          const identity = JSON.stringify([actorId, entry.id]);
          const prior = findIdentity.get(sessionId, entry.kind, identity);
          if (prior) {
            if (entry.removed) hide.run(sessionId, identity);
            else if (!prior.removed && !prior.body.equals(entry.body)) fail('MERGE_ENTRY_CONFLICT');
            continue;
          }
          const alias = entry.kind === 'memory' && findAlias.get(sessionId, identity);
          if (alias) {
            if (!findName.get(sessionId, 'memory', alias.name)?.body.equals(entry.body)) fail('MERGE_ENTRY_CONFLICT');
            continue;
          }
          let name = entry.kind === 'message' ? COMPANION_HISTORY_CLIENT_PREFIX + identity
            : entry.kind === 'attachment' ? identity : entry.name;
          let existing = findName.get(sessionId, entry.kind, name);
          for (let attempt = 1; entry.kind === 'memory' && existing && !existing.body.equals(entry.body); attempt++) {
            if (attempt > 50) fail('MERGE_ENTRY_CONFLICT');
            name = renamedEntry(entry.name, actorId, attempt);
            existing = findName.get(sessionId, entry.kind, name);
          }
          if (existing) {
            if (!existing.body.equals(entry.body)) fail('MERGE_ENTRY_CONFLICT');
            if (entry.kind === 'memory') addAlias.run(sessionId, identity, name);
            continue;
          }
          add.run(sessionId, entry.kind, identity, name, entry.body, entry.removed ? 1 : 0);
          if (entry.kind === 'memory') {
            receipt.memories++;
            if (name !== entry.name) receipt.renamed.push(name);
          } else if (entry.kind === 'attachment') {
            receipt.attachments++;
          } else if (!entry.removed) {
            receipt.messages++;
          }
        }
        return receipt;
      });
    },
  };
}
