import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

async function fixture(root: string): Promise<{ file: string; migrations: Array<{ seq: number; fileName: string; sqlHash: string }> }> {
  const file = path.join(root, 'cindy-local-v1.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT);
      CREATE TABLE sessions(id TEXT PRIMARY KEY);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT);
      INSERT INTO migration_meta VALUES ('schema_version','0');
      INSERT INTO migration_history VALUES (0, '0000_init.sql', 'hash-0');
    `);
  } finally {
    db.close();
  }
  return { file, migrations: [{ seq: 0, fileName: '0000_init.sql', sqlHash: 'hash-0' }] };
}

it('inspects a compatible SQLite owner database over the stdio JSONL protocol', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-beta-'));
  const child = spawnTypeScriptHelper('src/main/localDb/betaProbeProcess.ts');
  try {
    expect(await nextMessage(child)).toBe('ready');
    const { file, migrations } = await fixture(root);
    const result = nextMessage(child);
    child.postMessage({ uri: pathToFileURL(file).href + '?mode=ro', migrations, schema: 0 });
    expect(await result).toBe(true);
  } finally {
    child.kill();
    await child.closed;
  }
  const brokenChild = spawnTypeScriptHelper('src/main/localDb/betaProbeProcess.ts');
  try {
    expect(await nextMessage(brokenChild)).toBe('ready');
    const broken = path.join(root, 'broken.db');
    await writeFile(broken, 'not a sqlite database');
    const result = nextMessage(brokenChild);
    brokenChild.postMessage({ uri: pathToFileURL(broken).href + '?mode=ro', migrations: [], schema: 0 });
    expect(await result).toBe(false);
  } finally {
    brokenChild.kill();
    await brokenChild.closed;
    await rm(root, { recursive: true, force: true });
  }
});
