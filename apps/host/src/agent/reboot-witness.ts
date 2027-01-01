import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { isBootIdentity } from '../../../desktop/src/main/profileHandoverRecoveryCore.js';
import type { RebootWitnessStore } from './retirement-coordinator.js';

export function openRebootWitness(target: string): RebootWitnessStore & { close(): void } {
  const root = realpathSync(target);
  const path = join(root, 'handover-reboot.sqlite');
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const identity = lstatSync(path, { bigint: true });
  function checkIdentity() {
    const next = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!next?.isFile() || next.nlink !== 1n || !next.ino || next.ino !== identity.ino || next.dev !== identity.dev ||
        realpathSync(target) !== root || (process.getuid && (Number(next.uid) !== process.getuid() || (next.mode & 0o077n) !== 0n)))
      throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  checkIdentity();
  const db = new DatabaseSync(path);
  try {
    checkIdentity();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    db.exec('CREATE TABLE IF NOT EXISTS reboot(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, machine TEXT NOT NULL, boot TEXT NOT NULL, fingerprint TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS opened(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT, machine TEXT, boot TEXT)');
    return {
      read() {
        checkIdentity();
        const row = db.prepare('SELECT scope,machine,boot,fingerprint FROM reboot WHERE id=1').get();
        if (!row) return null;
        if (typeof row.scope !== 'string' || typeof row.machine !== 'string' || !isBootIdentity(row.boot) ||
            typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint))
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        return { scope: row.scope, machine: row.machine, boot: row.boot, fingerprint: row.fingerprint };
      },
      remember(record) {
        checkIdentity();
        db.prepare('INSERT OR REPLACE INTO reboot(id,scope,machine,boot,fingerprint) VALUES(1,?,?,?,?)').run(record.scope, record.machine, record.boot, record.fingerprint);
        checkIdentity();
      },
      opened() {
        checkIdentity();
        const row = db.prepare('SELECT scope,machine,boot FROM opened WHERE id=1').get();
        return row && typeof row.scope === 'string' && typeof row.machine === 'string' && isBootIdentity(row.boot)
          ? { scope: row.scope, machine: row.machine, boot: row.boot } : null;
      },
      consume(opened) {
        checkIdentity();
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec('DELETE FROM reboot WHERE id=1');
          db.prepare('INSERT OR REPLACE INTO opened VALUES(1,?,?,?)').run(opened.scope, opened.machine, opened.boot);
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
        checkIdentity();
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
