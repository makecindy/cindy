import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory.js';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PREPARE_MS = 5 * 60 * 1000;

export interface LibraryOperationRequest {
  scope: string;
  fingerprint: string;
  target: string;
  action: 'relocate' | 'revert-default' | 'unbind' | 'delete' | 'reattach-legacy';
}

export interface LibraryOperationResult {
  status: 'committed' | 'failed';
  generation: number;
  code?: string;
}

interface RecordedOperation {
  id: string;
  request: string;
  result: string | null;
  settled: number | null;
  evidence: string | null;
}

function serializeRequest(r: LibraryOperationRequest): string {
  return JSON.stringify([r.scope, r.action, r.fingerprint, r.target]);
}

export class LibraryOperationStore implements Disposable {
  private readonly db: Database.Database;
  private readonly tickets = new Map<string, { request: string; generation: number; until: number }>();

  constructor(file: string, private readonly owner: string,
    private readonly authority: () => { owner: string; generation: number }, private readonly now = Date.now) {
    this.checkOwner();
    this.db = new Database(file, { nativeBinding: resolveBetterSqliteNativeBinding() });
    this.db.pragma('synchronous = FULL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS library_operation (
      owner TEXT NOT NULL, id TEXT NOT NULL, request TEXT NOT NULL, journal TEXT,
      evidence TEXT, result TEXT, settled INTEGER, PRIMARY KEY (owner,id), UNIQUE(owner,journal)
    )`);
    this.pruneExpired();
  }

  private checkOwner() {
    const current = this.authority();
    if (current.owner !== this.owner) throw new Error('Library operation owner changed');
    return current;
  }

  prepare(request: LibraryOperationRequest) {
    const { generation } = this.checkOwner();
    const now = this.now();
    for (const [id, ticket] of this.tickets) if (ticket.until <= now) this.tickets.delete(id);
    const id = randomUUID();
    this.tickets.set(id, { request: serializeRequest(request), generation, until: now + PREPARE_MS });
    return id;
  }

  accept(id: string, request: LibraryOperationRequest): 'execute' | 'lookup' {
    const { generation } = this.checkOwner();
    const encoded = serializeRequest(request);
    const existing = this.row(id);
    if (existing) {
      if (existing.request !== encoded) throw new Error('Library operation parameters changed');
      return 'lookup';
    }
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.until <= this.now() || ticket.generation !== generation || ticket.request !== encoded) {
      throw new Error('Library operation ticket is invalid');
    }
    this.db.prepare('INSERT INTO library_operation (owner,id,request) VALUES (?,?,?)').run(this.owner,id,encoded);
    this.tickets.delete(id);
    return 'execute';
  }

  private row(id: string) {
    return this.db.prepare('SELECT * FROM library_operation WHERE owner=? AND id=?')
      .get(this.owner,id) as RecordedOperation | undefined;
  }

  getOutcome(id: string, request: LibraryOperationRequest): LibraryOperationResult | 'unknown' {
    this.checkOwner();
    const row = this.row(id);
    if (!row?.result || row.request !== serializeRequest(request) ||
        row.settled === null || row.settled + RETENTION_MS <= this.now()) return 'unknown';
    return JSON.parse(row.result) as LibraryOperationResult;
  }

  recovery(journal: string) {
    this.checkOwner();
    return this.db.prepare(`SELECT *,
      json_extract(CASE WHEN json_valid(evidence) THEN evidence END,'$.ownerScopeKey') AS ownerScopeKey,
      json_extract(CASE WHEN json_valid(evidence) THEN evidence END,'$.bindingEvidence') AS bindingEvidence
      FROM library_operation WHERE owner=? AND journal=?`)
      .get(this.owner,journal) as (RecordedOperation & { ownerScopeKey: string | null; bindingEvidence: string | null }) | undefined;
  }

  acceptRecovery(journal: string, request: LibraryOperationRequest, ownerScopeKey: string, bindingEvidence: string | null,
    preparedId?: string) {
    this.checkOwner();
    const encoded = serializeRequest(request);
    const evidence = JSON.stringify({ ownerScopeKey,bindingEvidence });
    const row = this.recovery(journal);
    if (row) {
      if ((preparedId && preparedId !== row.id) || row.request !== encoded || row.evidence !== evidence) throw new Error('Library recovery evidence changed');
      if (row.result !== null && JSON.parse(row.result).status !== 'committed') {
        throw new Error('Failed library operation cannot clear recovery evidence');
      }
      return { id: row.id, committed: row.result !== null };
    }
    if (preparedId) {
      const changed = this.db.prepare(`UPDATE library_operation SET journal=?,evidence=?
        WHERE owner=? AND id=? AND request=? AND journal IS NULL AND result IS NULL`)
        .run(journal,evidence,this.owner,preparedId,encoded).changes;
      if (!changed) throw new Error('Library journal does not match the accepted operation');
      return { id: preparedId, committed: false };
    }
    const id = randomUUID();
    this.db.prepare('INSERT INTO library_operation (owner,id,request,journal,evidence) VALUES (?,?,?,?,?)')
      .run(this.owner,id,encoded,journal,evidence);
    return { id, committed: false };
  }

  publish(id: string, request: LibraryOperationRequest, result: LibraryOperationResult) {
    const { generation } = this.checkOwner();
    const encoded = JSON.stringify(result);
    if (generation !== result.generation) throw new Error('Library operation writer changed');
    const changed = this.db.prepare(`UPDATE library_operation SET result=?,settled=?
      WHERE owner=? AND id=? AND request=? AND result IS NULL`)
      .run(encoded,this.now(),this.owner,id,serializeRequest(request)).changes;
    if (!changed) throw new Error('Library operation is no longer pending');
  }

  nextCommittedCleanup(ownerScopeKey: string): string | undefined {
    this.checkOwner();
    const row = this.db.prepare(`SELECT id FROM library_operation WHERE owner=? AND journal IS NOT NULL
      AND json_extract(CASE WHEN json_valid(evidence) THEN evidence END,'$.ownerScopeKey')=?
      AND result IS NOT NULL AND json_extract(result,'$.status')='committed' ORDER BY id LIMIT 1`).get(this.owner,ownerScopeKey);
    return (row as {id: string} | undefined)?.id;
  }

  private pruneExpired() {
    this.db.prepare('DELETE FROM library_operation WHERE owner=? AND journal IS NULL AND settled<=?')
      .run(this.owner,this.now() - RETENTION_MS);
  }

  finishCleanup(id: string, ownerScopeKey: string) {
    this.checkOwner();
    const changed = this.db.prepare(`UPDATE library_operation SET journal=NULL,evidence=NULL WHERE owner=? AND id=?
      AND journal IS NOT NULL AND result IS NOT NULL AND json_extract(result,'$.status')='committed'
      AND json_extract(CASE WHEN json_valid(evidence) THEN evidence END,'$.ownerScopeKey')=?`)
      .run(this.owner,id,ownerScopeKey).changes;
    if (!changed) throw new Error('Library cleanup evidence is missing or belongs to another owner scope');
    this.pruneExpired();
  }

  [Symbol.dispose]() { this.db.close(); }
}
