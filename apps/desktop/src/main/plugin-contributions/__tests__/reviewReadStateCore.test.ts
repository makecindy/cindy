import { execFile, type ExecFileException } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSystemErrorMap, promisify } from 'node:util';
import { expect, it } from 'vitest';
import { isIpcErrorCode } from '../../../shared/ipc-errors.js';
import { createReviewReadStateCore } from '../reviewReadStateCore.js';

const systemErrors = getSystemErrorMap();
const systemErrorCodes = new Set([...systemErrors.values()].map(([code]) => code));
const childErrorCodes = new Set([
  'ERR_ASSERTION',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'ERR_INVALID_ARG_TYPE',
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'FILE_READ_UNCERTAIN',
  'FILE_CONTENT_CHANGED',
]);
const safeWriterMessages = new Set([
  'Review markers are busy',
  'Review markers unavailable',
  'source file changed while being read',
  'File could not be safely verified',
  'File content changed while it was being read',
  'marker published without its cross-process lock',
  'No positive file delay in marker writer',
]);

function isSafeWriterCode(code: unknown): code is string {
  return typeof code === 'string'
    && (systemErrorCodes.has(code) || childErrorCodes.has(code) || isIpcErrorCode(code));
}

type WriterFailure = Pick<ExecFileException, 'code' | 'killed' | 'stderr'>
  & Pick<NodeJS.ErrnoException, 'errno'>
  & { signal?: NodeJS.Signals | null };

function formatWriterFailure(side: string, error: WriterFailure): string {
  const stderr = typeof error.stderr === 'string' ? error.stderr : '';
  const exception = /^(Error|TypeError|RangeError|SyntaxError|ReferenceError|AggregateError|BoundedFileReadUncertainError|BoundedFileReadChangedError)(?: \[([A-Z0-9_]+)\])?: ([^\r\n]*)/m.exec(stderr);
  const rawMessage = exception?.[3] ?? '';
  const ipcPrefix = /^\[([A-Z0-9_]+)\] /.exec(rawMessage);
  const message = rawMessage.slice(ipcPrefix?.[0].length ?? 0);
  const code = [
    exception?.[2],
    ipcPrefix?.[1],
    /^([A-Z0-9_]+):/.exec(message)?.[1],
    /^\s*code: ['"]([A-Z0-9_]+)['"],?\s*$/m.exec(stderr)?.[1],
    error.code,
  ].find(isSafeWriterCode);
  const errno = [
    error.errno,
    Number(/^\s*errno: (-?\d+),?\s*$/m.exec(stderr)?.[1]),
  ].find(value => value !== undefined && systemErrors.has(value));
  const summary = exception
    ? `${exception[1]}: ${safeWriterMessages.has(message) ? message : '[redacted]'}`
    : 'exception unavailable';
  const signal = error.signal && Object.hasOwn(os.constants.signals, error.signal) ? error.signal : 'none';
  const exit = typeof error.code === 'number' && Number.isInteger(error.code) ? error.code : 'unavailable';
  return `Review marker writer ${side} failed: code=${code ?? 'unavailable'}, errno=${errno ?? 'unavailable'}; `
    + `${summary}; exit=${exit}, signal=${signal}, killed=${error.killed ?? 'unavailable'}`;
}

it('keeps a safe first exception and system error fields in the retry summary', () => {
  const errno = [...systemErrors].find(([, [code]]) => code === 'EPERM')![0];
  const privateText = 'synthetic-token at C:\\private\\fixture';
  const summary = formatWriterFailure('left', Object.assign(new Error(privateText), {
    code: 1,
    signal: null,
    killed: false,
    stdout: privateText,
    stderr: `Error: EPERM: ${privateText}\n    at ${privateText}\n  errno: ${errno},\n  code: 'EPERM'\n`,
  }));

  expect(summary.slice(0, 160)).toContain(`code=EPERM, errno=${errno}; Error: [redacted]`);
  expect(summary).toContain('exit=1, signal=none, killed=false');
  expect(summary).not.toMatch(/synthetic-token|private|fixture/);
});

it('keeps a recognized review exception without passing through an unknown one', () => {
  expect(formatWriterFailure('right', Object.assign(new Error(), {
    code: 1,
    stderr: 'Error: [PRECONDITION_FAILED] Review markers are busy\n    at /synthetic/path\n',
  })).slice(0, 160)).toContain('code=PRECONDITION_FAILED, errno=unavailable; Error: Review markers are busy');

  const unknown = formatWriterFailure('right', Object.assign(new Error(), {
    code: 'SYNTHETIC_SECRET',
    stderr: 'TypeError: Bearer synthetic-secret\n  code: "SYNTHETIC_SECRET"\n',
  }));
  expect(unknown).toContain('code=unavailable, errno=unavailable; TypeError: [redacted]');
  expect(unknown).not.toMatch(/synthetic|Bearer/i);
});

it('merges two processes marking fifty independent review decisions each', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contribution-markers-'));
  const file = path.join(root, 'review-read.json');
  const script = `
    import {createReviewReadStateCore} from './src/main/plugin-contributions/reviewReadStateCore.ts';
    const [file, prefix] = process.argv.slice(1);
    const fs = (await import('node:fs')).default;
    const rename = fs.renameSync;
    fs.renameSync = (source,destination) => {
      if(destination === file && JSON.parse(fs.readFileSync(file+'.lock','utf8')).pid !== process.pid)
        throw Error('marker published without its cross-process lock');
      rename(source,destination);
    };
    const ids = Array.from({length:50}, (_,i) => prefix+i);
    const api = {owner:'A', changes:async()=>({changedAt:'now',eventCount:50}),
      list:async()=>({plugins:ids.map(pluginId=>({pluginId})),nextCursor:null}),
      detail:async()=>({history:{events:[{type:'disabled',at:'now',eventId:'event'}]}})};
    const core=createReviewReadStateCore({publicApi:()=>api, ownerKey:()=>'A', assertOwner:()=>{},
      file:()=>file, passive:()=>false, organizationScope:()=>null});
    for(const update of await core.reviewUpdates()) await core.markReviewRead(update.pluginId, update.key);
    if(process.env.CINDY_TEST_SLOW_FS==='1'){
      const delays=globalThis[Symbol.for('cindy.testSlowFs')]?.first;
      if (!delays?.some(ms=>ms>0)) throw Error('No positive file delay in marker writer');
      console.log('positive delay in writer '+prefix);
    }
  `;
  try {
    const sides = ['left', 'right'];
    const children = await Promise.allSettled(sides.map(id =>
      promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', '../host/src/loaders/test-slow-fs.ts', '--input-type=module', '-e', script, file, id],
        { cwd: path.resolve(import.meta.dirname, '../../../..') })));
    for (const [index, child] of children.entries()) {
      if (child.status === 'rejected') {
        throw new Error(formatWriterFailure(sides[index], child.reason as WriterFailure));
      }
      if (process.env.CINDY_TEST_SLOW_FS === '1') expect(child.value.stdout).toContain('positive delay in writer');
    }
    const markers = JSON.parse(await readFile(file, 'utf8')).read;
    expect(Object.keys(markers).sort()).toEqual(['left', 'right'].flatMap(p =>
      Array.from({ length: 50 }, (_, i) => p + i)).sort());
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('uses the same organization decisions for refresh and mark, and rejects a stale owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'team-markers-'));
  let owner = 'A', puts = 0;
  const file = () => path.join(root, owner + '.json');
  const core = createReviewReadStateCore({
    publicApi: () => ({ owner } as never), ownerKey: () => owner, assertOwner: original => {
      if (owner !== original) throw Error('owner changed');
    }, file, passive: () => false, organizationScope: () => ({ id: 'team', lease: owner }), serverStatus: () => undefined,
    teamApi: () => ({
      changes: async () => ({ changedAt: 'now', eventCount: 1, readUpdatedAt: null }),
      listPages: async () => ({ plugins: [{ id: 'team', latestReviewEvent: { id: 'e', kind: 'approved', at: 'now' } }], nextCursor: null }),
      markReviewReads: async () => { puts++; },
    } as never),
  });
  try {
    const [entry] = (await core.organizationReviewUpdates()).updates;
    expect(entry?.pluginId).toBe('org:team');
    await core.markReviewRead(entry!.pluginId, entry!.key);
    expect(puts).toBe(1);
    owner = 'B';
    await expect(core.markReviewRead(entry!.pluginId, entry!.key)).rejects.toThrow();
    await expect(readFile(file())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(puts).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('isolates pending replies, cached reads and local markers across organizations of one account', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'org-review-'));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let org = 'A', block = true;
  const fetched: string[] = [], pushed: string[] = [];
  const core = createReviewReadStateCore({
    ownerKey: () => 'account', assertOwner() {}, publicApi: () => ({owner:'account'} as never),
    file: () => path.join(root, 'markers'), passive: () => false, organizationScope: () => ({ id: org, lease: org }), serverStatus: () => undefined,
    teamApi() {
      const original = org;
      return {
        changes: async () => ({changedAt:'now', eventCount:2, readUpdatedAt:'same-token'}),
        listPages: async () => ({nextCursor:null, plugins:[original, 'shared'].map(id => ({
          id, latestReviewEvent:{id:'same-key',kind:'approved',at:'now'}
        }))}),
        reviewReads: async () => {
          fetched.push(original);
          if (block && original === 'A') { entered.resolve(); await release.promise; }
          return {readUpdatedAt:'same-token', reads: original === 'A' ? {shared:'same-key'} : {}};
        },
        markReviewReads: async () => { pushed.push(original); return {readUpdatedAt:'same-token', reads:{}}; },
      } as never;
    }
  });
  try {
    const old = core.organizationReviewUpdates();
    await entered.promise;
    org = 'B';
    const fresh = core.organizationReviewUpdates();
    const replies = Promise.allSettled([old, fresh]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fetched).toContain('B');
    release.resolve();
    const [a, b] = await replies;
    expect(b.status === 'fulfilled' && b.value.updates.map(x => x.pluginId)).toEqual(['org:B', 'org:shared']);
    expect(a.status).toBe('rejected');
    block = false;
    org = 'A';
    expect((await core.organizationReviewUpdates()).updates[1]?.unread).toBe(false);
    org = 'B';
    expect((await core.organizationReviewUpdates()).updates[1]?.unread).toBe(true);
    expect(pushed).toEqual([]);
  } finally { release.resolve(); await rm(root, {recursive:true,force:true}); }
});
