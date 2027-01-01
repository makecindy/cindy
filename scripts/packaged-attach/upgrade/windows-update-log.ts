import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readRange } from './mac-update-log.ts';

const updaterLogCap = 5*1024*1024;
const restartedByUpdater = (sample: Buffer, previous: number) => previous > updaterLogCap &&
  new RegExp(String.raw`^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\] \[INFO\] \[logger\] log truncated \(was ${previous} bytes, cap ${updaterLogCap} bytes\)\n`).test(sample.toString('latin1'));
export async function windowsUpdateLog(file: string) {
  let identity: string | undefined, offset = 0, digest = '', partial = '';
  const lines: string[] = [];
  async function read(initial: boolean) {
    const handle = await open(file,'r').catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT' || identity) throw e; });
    if (handle) try {
      const stat = await handle.stat({ bigint:true }), id = stat.dev + ':' + stat.ino;
      assert.ok(stat.isFile() && stat.ino && (!identity || identity === id), 'log identity changed');
      const end = Number(stat.size);
      assert.ok(end <= 8*1024*1024, 'log oversized');
      const sample = await readRange(handle,0,end);
      if (identity && end < offset && restartedByUpdater(sample,offset)) { offset = 0; partial = ''; }
      else {
        assert.ok(end >= offset, 'log truncated');
        if (identity) assert.equal(createHash('sha256').update(sample.subarray(0,offset)).digest('hex'),digest,'log prefix changed');
      }
      if (!initial && end > offset) {
        const bytes = sample.subarray(offset);
        const parts = (partial + bytes.toString('latin1')).split('\n'); partial = parts.pop()!;
        for (const raw of parts) {
          const line = Buffer.from(raw,'latin1').toString().trimEnd().match(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\] \[(?:INFO|WARN|ERROR)\] (.+)$/);
          if (line) lines.push(line[1]);
        }
      }
      digest = createHash('sha256').update(sample).digest('hex'); identity = id; offset = end;
    } finally { await handle.close(); }
    return [...lines];
  }
  await read(true); return () => read(false);
}

type Manifest = Record<string,string>;
export async function fileHash(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
export async function snapshotInstallation(root: string): Promise<Manifest> {
  const base = await realpath(root), files: Manifest = Object.create(null);
  async function walk(dir: string) {
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      const file = path.join(dir,entry.name), name = path.relative(base,file).split(path.sep).join('/');
      assert.equal(await realpath(file),file,'installation contains a redirected entry');
      if (entry.isDirectory()) await walk(file);
      else { assert.ok(entry.isFile()); files[name] = await fileHash(file); }
    }
  }
  await walk(base); return files;
}
export function overwriteTarget(old: Manifest, next: Manifest, exe: string) {
  const name = Object.keys(old).sort().find(key => Object.hasOwn(next,key) && old[key] !== next[key] && key.toLowerCase() !== exe.toLowerCase());
  assert.ok(name && name.split(/[\\/]/).every(part => /^[^:\\/]+$/.test(part) && !part.endsWith('.') && !part.endsWith(' ')), 'no safe overwrite target');
  assert.match(old[name],/^[0-9a-f]{64}$/); assert.match(next[name],/^[0-9a-f]{64}$/);
  return name;
}
export async function lockedTarget(root: string, relative: string) {
  const base = await realpath(root), file = await realpath(path.join(base,relative));
  assert.equal(file, path.join(base,relative)); assert.ok(!path.relative(base,file).startsWith('..'));
  return file;
}
export async function releaseOnFailure(read: () => Promise<string[]>, release: () => Promise<void>, signal: AbortSignal) {
  try {
    for (;;) {
      signal.throwIfAborted();
      if ((await read()).some(line => line.startsWith('[installer] install failed: '))) break;
      await delay(30, undefined, { signal });
    }
  } finally { await release(); }
}
export function rollbackReceipt(lines: string[], file: string, event: {can_retry:boolean; rollback_failed:boolean; relaunch_on_close:boolean},
  old: Manifest, next: Manifest, disk: Manifest, allowed: string[], action:'retry'|'close') {
  const failed = lines.findIndex(line => line.startsWith('[installer] install failed: '));
  const hit = lines.slice(0,failed).some(line => {
    const m = /^\[copy\] attempt 5 failed for (.+): .*\(os error 32\)$/.exec(line);
    return m && path.win32.relative(file,m[1]) === '';
  });
  assert.ok(hit && failed >= 0, 'injection-missed');
  assert.ok(!event.rollback_failed && !lines.some(s => s.startsWith('[installer] ROLLBACK ALSO FAILED:')), 'rollback failed');
  assert.ok(lines.indexOf('[installer] rollback succeeded') > failed && event.can_retry, 'retry unavailable');
  if (action === 'close') assert.ok(event.relaunch_on_close, 'old version cannot relaunch');
  for (const [name,hash] of Object.entries(old)) assert.equal(disk[name],hash,'old bytes changed: ' + name);
  for (const name of Object.keys(disk).filter(name => !Object.hasOwn(old,name)))
    assert.ok(allowed.includes(name) && Object.hasOwn(next,name) && disk[name] === next[name], 'unexpected addition');
  return { status:'rolled-back', action };
}
