import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';

function unavailable(): never {
  throw Error('MEDIA_REFERENCES_UNAVAILABLE');
}

type Row = { value: unknown; shape: 'text' | 'files' | 'items' };

const sources = [
  ['sessions', 'title'], ['sessions', "coalesce(summary, '')"],
  ['messages', 'content'], ['messages', "coalesce(agent_meta, '')"],
  ['agent_input_queue_snapshots', 'payload', 'items'],
  ['bot_group_messages', 'content'], ['bot_group_messages', 'attachments_json', 'items'],
  ['bot_group_messages', 'files_json', 'files'],
  ['bot_group_plans', 'request_text'], ['bot_group_plans', 'attachments_json', 'items'],
] as const;
function select(limit: number) {
  return sources.map(([table, field, shape = 'text']) =>
    'SELECT CASE WHEN length(CAST(' + field + ' AS BLOB)) <= ' + limit + ' THEN ' + field + ' END AS value, ' +
    "'" + shape + "' AS shape FROM " + table).join(' UNION ALL ');
}
const sql = select(4194304);

function collect(hashes: Set<string>, row: Row, strict = true) {
  if (typeof row.value !== 'string') unavailable();
  if (strict && row.shape !== 'text') {
    const values: unknown = JSON.parse(row.value);
    if (!Array.isArray(values) || values.some(v => row.shape === 'files'
      ? typeof v !== 'string' : !v || typeof v !== 'object' || Array.isArray(v))) unavailable();
  }
  const text = row.value.replace(/\\u([a-f0-9]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/%([a-f0-9]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  for (const match of text.matchAll(/[a-f0-9]{64,}/gi)) {
    if (match[0].length !== 64) {
      if (strict) unavailable();
      continue;
    }
    hashes.add(match[0].toLowerCase());
  }
}

export function includeStoredMediaReferences(client: DbClient, live: Set<string>) {
  client.withMemberDatabase?.(db => {
    let bytes = 512 * 1024;
    for (const row of db.prepare(select(bytes) + ' LIMIT 2048').iterate() as Iterable<Row>) {
      if (typeof row.value !== 'string') continue;
      bytes -= Buffer.byteLength(row.value);
      if (bytes < 0) break;
      collect(live, row, false);
    }
  });
}

function stamp(db: Database.Database) {
  if (db.inTransaction) unavailable();
  return [db.pragma('data_version', { simple: true }), db.prepare('SELECT total_changes()').pluck().get()].join('/');
}

export function captureStoredMediaReferences(client: DbClient) {
  let connection: Database.Database | undefined;
  let revision: string | undefined;
  let initial: Set<string> | undefined;
  function check() {
    if (!client.withMemberDatabase) unavailable();
    client.withMemberDatabase(db => {
      const before = stamp(db);
      if (connection === db && revision === before) return;
      const found = new Set<string>();
      let budget = 16 * 1024 * 1024;
      let rows = 32768;
      for (const row of db.prepare(sql).iterate() as Iterable<Row>) {
        if (typeof row.value !== 'string' || --rows < 0) unavailable();
        budget -= Buffer.byteLength(row.value);
        if (budget < 0) unavailable();
        collect(found, row);
      }
      if (stamp(db) !== before) unavailable();
      initial ??= found;
      for (const hash of found) if (!initial.has(hash)) unavailable();
      connection = db;
      revision = before;
    });
  }
  check();
  if (!initial) unavailable();
  return { hashes: initial as ReadonlySet<string>, assertCurrent: check };
}

function assertSettledJournals(directory: string) {
  for (const endpoint of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{64}$/.test(endpoint)) unavailable();
    const root = path.join(directory, endpoint);
    const status = fs.lstatSync(root, { bigint: true });
    if (!status.isDirectory() || fs.realpathSync.native(root) !== root) unavailable();
    for (const name of fs.readdirSync(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) unavailable();
      const file = path.join(root, name);
      const info = fs.lstatSync(file, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n || fs.realpathSync.native(file) !== file || info.size > 8n * 1024n * 1024n)
        unavailable();
      let row: unknown;
      try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { unavailable(); }
      if (!row || typeof row !== 'object' || Array.isArray(row)) unavailable();
      const entry = row as Record<string, unknown>;
      if (entry.version !== 1 || typeof entry.signature !== 'string' || !entry.signature ||
          'intent' in entry || typeof entry.receipt !== 'string' || !entry.receipt) unavailable();
    }
  }
}

export function assertNoPendingMediaRecovery(profile: string, owner: string) {
  for (const root of [profile, ownerScopedPath(profile, owner)]) {
    const status = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!status) continue;
    if (!status.isDirectory() || fs.realpathSync.native(root) !== root) unavailable();
    for (const name of fs.readdirSync(root)) {
      if (/^(?:composer-drafts|desktop-remote-outbox)\.json[.-]/i.test(name)) unavailable();
      if (!/^(?:bot-group-outbox|chat-send-journal)$/i.test(name)) continue;
      const dir = path.join(root, name);
      if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) unavailable();
      if (/^chat-send-journal$/i.test(name)) assertSettledJournals(dir);
      else if (fs.readdirSync(dir).length) unavailable();
    }
  }
}
