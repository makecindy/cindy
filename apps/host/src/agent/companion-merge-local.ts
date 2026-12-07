import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { renamedEntry } from '../../../desktop/src/main/companion-cloud/merge.js';
import { COMPANION_HISTORY_CLIENT_PREFIX } from '../../../desktop/src/main/companion-cloud/mirror.js';

const APPLICATION_ID = 0x434d4c31;
const MAX_OPERATIONS = 128;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

interface Installation {
  actorId: string;
  installationId: string;
}
interface Selection {
  keep: Installation & { sessionId: string };
  sources: readonly Installation[];
}
interface Start extends Selection {
  intentId: string;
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
  if (!selection.sources.length || selection.sources.length > 20) fail('INVALID_MERGE_SOURCES');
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
  }).sort((a, b) => a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0);
  return { keep, sources };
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
  function checkOwner(): Scope {
    const now = ports.readScope();
    if (now?.ownerId !== owner || now.ownerGeneration !== ownerGeneration
      || now.databaseIdentity !== databaseIdentity) return fail('MERGE_OWNER_CHANGED');
    return now;
  }
  function write<T>(run: () => T): T {
    const hold = checkOwner().holdGeneration;
    const check = () => {
      if (checkOwner().holdGeneration !== hold) fail('MERGE_HOLD_CHANGED');
      ports.assertWritable();
    };
    check();
    if (database.pragma('busy_timeout', { simple: true }) !== 0) fail('INVALID_MERGE_DATABASE_TIMEOUT');
    return database.transaction(() => {
      check();
      const result = run();
      check();
      return result;
    }).immediate();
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
  function stepRow(operationId: string, source: string, stepId: string) {
    return database.prepare<[string, string, string], ReceiptRow>(
      'SELECT input, receipt FROM merge_local_receipts WHERE operationId = ? AND source = ? AND stepId = ?',
    ).get(operationId, source, stepId);
  }
  function writeStep(step: Step, input: string | null, apply: (target: Selection['keep'], actorId: string) => Receipt): Receipt {
    const operationId = identifier(step.operationId);
    const source = installationKey(step.source);
    const stepId = identifier(step.stepId);
    return write(() => {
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
      write(() => {
        const application = database.pragma('application_id', { simple: true });
        if (application === APPLICATION_ID) return ensureOwner();
        if (application !== 0 || database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          fail('INVALID_MERGE_DATABASE');
        }
        database.exec(SCHEMA);
        database.prepare('INSERT INTO merge_local_owner VALUES (1, ?)').run(owner);
        database.pragma(`application_id = ${APPLICATION_ID}`);
      });
    },
    begin(start: Start): string {
      const selection = JSON.stringify(normalize(start));
      const intent = identifier(start.intentId);
      return write(() => {
        ensureOwner();
        const previous = database.prepare<[string], OperationRow>(
          'SELECT * FROM merge_local_operations WHERE intentId = ?',
        ).get(intent);
        if (previous) {
          if (previous.selection !== selection) fail('MERGE_INTENT_CONFLICT');
          return previous.id;
        }
        const count = database.prepare<[], number>('SELECT count(*) FROM merge_local_operations').pluck().get() ?? 0;
        if (count >= MAX_OPERATIONS) fail('MERGE_OPERATION_LIMIT');
        const id = randomUUID();
        database.prepare('INSERT INTO merge_local_operations VALUES (?, ?, ?)').run(id, intent, selection);
        return id;
      });
    },
    find(selection: Selection) {
      const key = JSON.stringify(normalize(selection));
      return read(() => database.prepare<[string], Pick<OperationRow, 'id' | 'intentId'>>(
        'SELECT id, intentId FROM merge_local_operations WHERE selection = ? ORDER BY rowid',
      ).all(key));
    },
    receipt(step: Step): Receipt | undefined {
      return read(() => {
        const row = stepRow(identifier(step.operationId), installationKey(step.source), identifier(step.stepId));
        return row && JSON.parse(row.receipt);
      });
    },
    rememberUnknown(step: Step) {
      return writeStep(step, null, () => ({ status: 'RESULT_UNKNOWN' }));
    },
    importLocal(batch: Batch): Receipt {
      const prepared = prepareBatch(batch.entries);
      const source = installationKey(batch.source);
      return writeStep(batch, prepared.input, ({ sessionId }, actorId) => {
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
