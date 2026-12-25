import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { readForkRequestRecord, type ForkRequestRecord } from '../../../desktop/src/main/maker-orchestration/forkRequestRecord.js';

function syncDirectory(directory: string) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function install(file: string, body: string, check: () => void, beforeRename = check) {
  check();
  const staged = stageExclusiveFileSync(file, body, 0o600, '.fork.tmp');
  try {
    beforeRename();
    fs.renameSync(staged, file);
  } catch (error) {
    check();
    fs.rmSync(staged, { force: true });
    throw error;
  }
}

export class ForkReceiptPublication {
  private readonly redo?: Database.Database;
  private readonly blocked = new Set<string>();

  constructor(private readonly directory: string) {
    try {
      syncDirectory(path.dirname(directory));
      syncDirectory(directory);
    } catch (error) {
      if (!['EISDIR', 'EPERM', 'EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      this.redo = new Database(path.join(path.dirname(directory), 'fork-receipt-publications.db'));
      this.redo.pragma('synchronous = FULL');
      this.redo.exec('CREATE TABLE IF NOT EXISTS publication (name TEXT PRIMARY KEY, body TEXT NOT NULL, previous TEXT)');
    }
    const journal = path.join(path.dirname(directory), 'fork-receipt-publications.db');
    if (!this.redo && fs.existsSync(journal)) {
      this.redo = new Database(journal, { fileMustExist: true });
      this.redo.pragma('synchronous = FULL');
    }
  }

  async recover(check: () => void) {
    if (!this.redo) return;
    for (const row of this.redo.prepare('SELECT name, body, previous FROM publication').iterate() as Iterable<{
      name: string; body: string; previous: string | null;
    }>) {
      if (!/^[0-9a-f]{64}\.json$/.test(row.name) || Buffer.byteLength(row.body) > 32_768) {
        throw new Error('Invalid fork receipt publication');
      }
      const file = path.join(this.directory, row.name);
      let content: Buffer | null | undefined;
      try { content = await readBoundedFileNoFollow(file, 32_768, { rejectHardLinks: true, nonBlocking: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || fs.lstatSync(file, { throwIfNoEntry: false })) {
          this.blocked.add(file);
          continue;
        }
      }
      check();
      if (content?.toString() === row.body) continue;
      if (content !== undefined && (content === null || content.toString() !== row.previous)) {
        const last = JSON.parse(row.body) as ForkRequestRecord;
        if (content && last.phase === 'failed' && !last.reservation) {
          const successor = await readForkRequestRecord(file, last.fingerprint).catch(() => null);
          check();
          if (successor && !successor.reservation && successor.childId === last.childId) continue;
        }
        this.blocked.add(file);
        continue;
      }
      install(file, row.body, check);
    }
  }

  assertReadable(file: string) {
    if (this.blocked.has(file)) throw new Error('Fork receipt publication requires reconciliation');
  }

  save(file: string, record: ForkRequestRecord, check: () => void) {
    this.assertReadable(file);
    check();
    const body = JSON.stringify(record);
    if (Buffer.byteLength(body) > 32_768) throw new Error('Fork receipt exceeds the size limit');
    let journaled = false;
    try {
      install(file, body, check, () => {
        check();
        if (!this.redo) return;
        this.redo.prepare(`INSERT INTO publication (name, body) VALUES (?, ?)
          ON CONFLICT(name) DO UPDATE SET previous = publication.body, body = excluded.body`).run(path.basename(file), body);
        journaled = true;
      });
      if (!this.redo) syncDirectory(this.directory);
    } catch (error) {
      if (journaled) this.blocked.add(file);
      throw error;
    }
  }

  close() { this.redo?.close(); }
}
