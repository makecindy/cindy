import { execFile, type ExecFileException } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createReviewReadStateCore } from '../reviewReadStateCore.js';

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
        const error = child.reason as ExecFileException;
        const summarize = (output?: string) => output === undefined ? 'unavailable'
          : JSON.stringify(output.length > 512 ? '...' + output.slice(-512) : output);
        throw new Error(
          `Review marker writer ${sides[index]} failed (code=${error.code ?? 'unavailable'}, signal=${error.signal ?? 'none'}, ` +
          `killed=${error.killed ?? 'unavailable'}, stderr=${summarize(error.stderr)}, stdout=${summarize(error.stdout)})`,
          { cause: child.reason },
        );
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
