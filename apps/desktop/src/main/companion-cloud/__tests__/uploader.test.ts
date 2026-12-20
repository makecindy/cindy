import { botProjectMemoryReview } from '../../maker-ipc/botProjectMode.js';
import { describe, expect, it, vi } from 'vitest';
import { resolveCompanionSkillFiles } from '../skillFiles.js';
import { canonicalJson, COMPANION_SESSION_CLEAR_KEY, COMPANION_VALUE_MAX_BYTES, createCompanionUploader, valueHash as canonicalHash, type CompanionPreferenceValue } from '../uploader.js';
import { createCompanionStore, readCompanionRows, readCompanionValue, STORE_INLINE_MAX_BYTES } from '../store.js';
import { fakeApi, memoryState, rejection } from './fakes.js';

const profile = (soul: string): CompanionPreferenceValue =>
  ({ key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul, systemPrompt: '', user: '' } });
const memory = (filename: string, content: string): CompanionPreferenceValue =>
  ({ key: `companion.memory.v1:${filename}`, value: { filename, content } });

function setup(server: Array<{ key: string; value: unknown; revision: number }> = [], options: { home?: () => boolean } = {}) {
  const rows = new Map(server.map(row => [row.key, { ...row }]));
  const { api, calls } = fakeApi((route, method, data) => {
    if (route === '/preferences' && method === 'GET') return [...rows.values()];
    const body = data as { key: string; expectedRevision: number; value: unknown };
    const current = rows.get(body.key)?.revision ?? 0;
    if (current !== body.expectedRevision) throw rejection(409, 'REVISION_CONFLICT', { revision: current });
    rows.set(body.key, { key: body.key, value: body.value, revision: current + 1 });
    return { revision: current + 1 };
  });
  const { state } = memoryState();
  let values: CompanionPreferenceValue[] = [];
  const log = { warn: vi.fn() };
  const onLostHome = vi.fn();
  const uploader = createCompanionUploader({ api, state, readValues: async () => values, log, maxValueBytes: 2000,
    ...(options.home ? { confirmHome: async () => options.home!(), onLostHome } : {}) });
  const writes = () => calls.filter(call => call.method === 'POST').map(call => call.data as { key: string; value: unknown; expectedRevision: number });
  return { uploader, state, calls, rows, writes, log, onLostHome, setValues: (next: CompanionPreferenceValue[]) => { values = next; } };
}

describe('companion profile uploader', () => {
  it('never moves the clear backwards or deletes it when a local copy lacks the boundary', async () => {
    const key = COMPANION_SESSION_CLEAR_KEY;
    const t = setup([{ key, value: { clearedAtMs: 20 }, revision: 5 }]);
    for (const at of [10, 20, 30, null, 10]) {
      t.setValues(at === null ? [] : [{ key, value: { clearedAtMs: at } }]);
      await t.uploader.syncBot('mia', 'actor-1');
    }
    expect(t.writes()).toEqual([expect.objectContaining({ key, expectedRevision: 5, value: { clearedAtMs: 30 } })]);
    const reads = t.calls.length;
    await t.uploader.syncBot('mia', 'actor-1');
    expect(t.calls).toHaveLength(reads);
  });

  it('does not retry a superseded preference write and accepts a fresh upload afterwards', async () => {
    const old = memory('a.md', 'old local memory');
    const newer = memory('a.md', 'new cloud memory');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = true;
    const { api, calls } = fakeApi(async (_route, method) => {
      if (method === 'GET') return [{ ...newer, revision: 2 }];
      if (held) {
        held = false;
        entered.resolve();
        await release.promise;
      }
      throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
    });
    const { state } = memoryState();
    state.update('bot', 'actor', entry => {
      entry.prefsSeeded = true;
      entry.prefs[old.key] = { hash: canonicalHash(memory('a.md', 'baseline').value), revision: 1, local: true };
    });
    let values = [old];
    const confirmHome = vi.fn(async () => true);
    const uploader = createCompanionUploader({ api, state, confirmHome, readValues: async () => values });
    const uploading = uploader.syncBot('bot', 'actor');
    const rejected = expect(uploading).rejects.toThrow('COMPANION_CHANGED');
    await entered.promise;
    uploader.invalidate('bot');
    release.resolve();
    await rejected;
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(confirmHome).not.toHaveBeenCalled();
    expect(state.bot('bot')?.prefs[old.key]?.revision).toBe(1);
    values = [newer];
    await uploader.syncBot('bot', 'actor');
    expect(state.bot('bot')?.prefs[old.key]).toMatchObject({ revision: 2, hash: canonicalHash(newer.value) });
  });

  it('uploads only changed values, as the companion actor', async () => {
    const t = setup();
    t.setValues([profile('soul v1'), memory('a.md', 'alpha')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().map(w => [w.key, w.expectedRevision])).toEqual([['companion.profile.v1', 0], ['companion.memory.v1:a.md', 0]]);
    expect(t.calls.every(call => call.actorId === 'actor')).toBe(true);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes()).toHaveLength(2);
    t.setValues([profile('soul v2'), memory('a.md', 'alpha')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().slice(2).map(w => [w.key, w.expectedRevision])).toEqual([['companion.profile.v1', 1]]);
    expect(t.state.bot('bot')?.prefs['companion.profile.v1']?.revision).toBe(2);
  });

  it('writes a null tombstone once for a value that disappeared locally', async () => {
    const t = setup();
    t.setValues([profile('soul'), memory('a.md', 'alpha')]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().slice(2)).toEqual([expect.objectContaining({ key: 'companion.memory.v1:a.md', value: null, expectedRevision: 1 })]);
  });

  it('seeds revisions from the server and never tombstones keys this device did not have', async () => {
    const t = setup([
      { key: 'companion.profile.v1', value: profile('soul').value, revision: 4 },
      { key: 'companion.memory.v1:elsewhere.md', value: { filename: 'elsewhere.md', content: 'x' }, revision: 2 },
      { key: 'other.app.key', value: 1, revision: 9 },
    ]);
    t.setValues([profile('soul'), memory('new.md', 'n')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().map(w => [w.key, w.expectedRevision])).toEqual([['companion.memory.v1:new.md', 0]]);
    expect(t.rows.get('companion.memory.v1:elsewhere.md')?.value).toEqual({ filename: 'elsewhere.md', content: 'x' });
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().slice(1).map(w => [w.key, w.value])).toEqual([['companion.memory.v1:new.md', null]]);
  });

  it('keeps a late server value the take-over did not restore, until this device really edits the key', async () => {
    const t = setup([{ key: 'companion.profile.v1', value: profile('v2').value, revision: 5 }]);
    t.state.update('bot', 'actor', entry => {
      entry.prefsSeeded = false;
      entry.prefs['companion.profile.v1'] = { hash: canonicalHash(profile('v1').value), revision: 4, local: true };
    });
    t.setValues([profile('v1')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes()).toEqual([]);
    expect(t.rows.get('companion.profile.v1')?.value).toEqual(profile('v2').value);
    t.setValues([profile('v3')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().map(w => [w.key, w.expectedRevision])).toEqual([['companion.profile.v1', 5]]);
  });

  it('re-checks the home and re-reads the server before overwriting a conflicting value, once', async () => {
    let home = true;
    const t = setup([], { home: () => home });
    t.setValues([memory('a.md', 'mine')]);
    await t.uploader.syncBot('bot', 'actor');
    t.rows.set('companion.memory.v1:a.md', { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'theirs' }, revision: 5 });
    t.setValues([memory('a.md', 'mine v2')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().slice(1).map(w => w.expectedRevision)).toEqual([1, 5]);
    expect(t.state.bot('bot')?.prefs['companion.memory.v1:a.md']).toMatchObject({ revision: 6, local: true });
    t.rows.set('companion.memory.v1:a.md', { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'new home' }, revision: 9 });
    home = false;
    t.setValues([memory('a.md', 'mine v3')]);
    await expect(t.uploader.syncBot('bot', 'actor')).rejects.toThrow('NOT_HOME');
    expect(t.onLostHome).toHaveBeenCalledOnce();
    expect(t.rows.get('companion.memory.v1:a.md')?.value).toEqual({ filename: 'a.md', content: 'new home' });
  });

  it('leaves a part that could not be read untouched in the cloud, and refuses a hand-over', async () => {
    const t = setup();
    const workbench = { key: 'companion.workbench.v1', value: { directories: [], tasks: { t: {} } } };
    t.setValues([profile('soul'), workbench]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul v2'), { key: 'companion.workbench.v1', value: null, unread: true }]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().map(w => [w.key, w.value === null])).toEqual([
      ['companion.profile.v1', false], ['companion.workbench.v1', false], ['companion.profile.v1', false]]);
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).rejects.toThrow('COMPANION_READ_INCOMPLETE');
  });

  it.each(['companion.todo.v1:todo:1', 'companion.routine.v1:r1'])('clears %s, which this computer uploaded before', async key => {
    const t = setup();
    t.setValues([profile('soul'), { key, value: { id: 'x' } }]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().filter(w => w.key === key).map(w => w.value)).toEqual([{ id: 'x' }, null]);
  });

  it('spreads a large first upload over cycles', async () => {
    const t = setup();
    t.setValues(Array.from({ length: 45 }, (_, i) => memory(`m${i}.md`, `v${i}`)));
    expect(await t.uploader.syncAll([{ botId: 'bot', actorId: 'actor' }])).toBe(true);
    expect(t.writes()).toHaveLength(30);
    expect(await t.uploader.syncAll([{ botId: 'bot', actorId: 'actor' }])).toBe(false);
    expect(t.writes()).toHaveLength(45);
  });

  it('skips oversized values without truncating and keeps going', async () => {
    const t = setup();
    t.setValues([memory('big.md', 'x'.repeat(5000)), memory('small.md', 's')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().map(w => w.key)).toEqual(['companion.memory.v1:small.md']);
    expect(t.log.warn).toHaveBeenCalledWith('Companion value too large to upload; skipped', expect.objectContaining({ keyKind: 'companion.memory.v1' }));
  });

  it('logs and retries later when the server keeps failing', async () => {
    const { api } = fakeApi(() => { throw rejection(503, 'UNAVAILABLE'); });
    const log = { warn: vi.fn() };
    const uploader = createCompanionUploader({ api, state: memoryState().state, readValues: async () => [profile('s')], log });
    await uploader.syncAll([{ botId: 'bot', actorId: 'actor' }]);
    expect(log.warn).toHaveBeenCalledWith('Companion upload will retry', { actorId: 'actor', code: 'UNAVAILABLE' });
  });

  it('uploads the capability setup like any value: once, on change, with a hand-over waiting for it too', async () => {
    const t = setup();
    const caps = (memory: boolean): CompanionPreferenceValue => ({ key: 'companion.capabilities.v1', value: { skills: ['a'], memory } });
    t.setValues([profile('soul'), caps(true)]);
    await t.uploader.syncBot('bot', 'actor', undefined, { requireAll: true });
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().filter(w => w.key === 'companion.capabilities.v1').map(w => w.value)).toEqual([{ skills: ['a'], memory: true }]);
    t.setValues([profile('soul'), caps(false)]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().filter(w => w.key === 'companion.capabilities.v1')).toHaveLength(2);
    t.setValues([profile('soul'), { key: 'companion.capabilities.v1', value: null, unread: true }]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.writes().filter(w => w.key === 'companion.capabilities.v1')).toHaveLength(2);
    await expect(t.uploader.syncBot('bot', 'actor', undefined, { requireAll: true })).rejects.toThrow('COMPANION_READ_INCOMPLETE');
  });

  it('serialises JSON with sorted keys', () => {
    expect(canonicalJson({ b: 1, a: [{ d: null, c: 'x' }], e: undefined })).toBe('{"a":[{"c":"x","d":null}],"b":1}');
  });
});

describe('skill files', () => {
  const key = 'companion.skill-files.v1:brew';
  const local = (name: string, sha256 = `sha-${name}`) =>
    ({ path: `scripts/${name}`, size: 3, sha256, absolutePath: `/skills/brew/scripts/${name}` });
  const run = async (localFiles: ReturnType<typeof local>[], upload: (file: { name: string }) => Promise<string>, known: Record<string, string> = {}) => {
    const retain = vi.fn();
    const values = await resolveCompanionSkillFiles([memory('a.md', 'a'), { key, value: null, localFiles }],
      { known: sha => known[sha], upload, retain, log: { warn: vi.fn() } });
    return { values, retain, list: values.find(value => value.key === key)! };
  };

  it('sends only what the room does not have, and reuses identical content', async () => {
    const upload = vi.fn(async (file: { name: string }) => `media-${file.name}`);
    const { values, list, retain } = await run([local('old.py'), local('new.py'), local('copy.py', 'sha-new.py')], upload, { 'sha-old.py': 'media-old' });
    expect(upload.mock.calls.map(([file]) => file.name)).toEqual(['new.py']);
    expect(values[0]?.key).toBe('companion.memory.v1:a.md');
    expect(list.value).toEqual({ slug: 'brew', files: [
      { path: 'scripts/old.py', size: 3, sha256: 'sha-old.py', mediaId: 'media-old' },
      { path: 'scripts/new.py', size: 3, sha256: 'sha-new.py', mediaId: 'media-new.py' },
      { path: 'scripts/copy.py', size: 3, sha256: 'sha-new.py', mediaId: 'media-new.py' }] });
    expect(retain).toHaveBeenCalledWith({ 'sha-old.py': 'media-old', 'sha-new.py': 'media-new.py' }, {});
  });

  it('holds the skill back while a failure may pass, so the upload cycle leaves its cloud list alone', async () => {
    const { list, retain } = await run([local('a.py')], async () => { throw new Error('ECONNRESET'); });
    expect(list).toEqual({ key, value: null, unread: true });
    expect(retain).not.toHaveBeenCalled();
  });

  it('moves on without a file that can never be sent, and says the list is incomplete', async () => {
    const upload = vi.fn(async (file: { name: string }) => {
      if (file.name === 'big.bin') throw new Error('ATTACHMENT_TOO_LARGE');
      return `media-${file.name}`;
    });
    const { list } = await run([local('big.bin'), local('a.py')], upload);
    expect(list.value).toEqual({ slug: 'brew', omitted: ['scripts/big.bin'], files: [{ path: 'scripts/a.py', size: 3, sha256: 'sha-a.py', mediaId: 'media-a.py' }] });
  });

  it('stops asking a server without file storage', async () => {
    const upload = vi.fn(async () => { throw rejection(503, 'MEDIA_STORAGE_UNAVAILABLE'); });
    const { list } = await run([local('a.py'), local('b.py')], upload);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(list.value).toEqual({ slug: 'brew', omitted: ['scripts/a.py', 'scripts/b.py'], files: [] });
  });

  it('lists an empty file without uploading it', async () => {
    const upload = vi.fn(async () => 'media');
    const { list } = await run([{ ...local('empty.py'), size: 0 }], upload);
    expect(upload).not.toHaveBeenCalled();
    expect(list.value).toEqual({ slug: 'brew', files: [{ path: 'scripts/empty.py', size: 0, sha256: 'sha-empty.py', mediaId: '' }] });
  });

  it('passes on what the cloud never had, until this computer has the file', async () => {
    const retain = vi.fn();
    const pass = (values: CompanionPreferenceValue[], gaps: Record<string, { omitted: string[] }>) =>
      resolveCompanionSkillFiles(values, { known: () => 'media', upload: async () => 'media', gaps, retain });
    const skill = { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: 'steps' } };
    const gaps = { brew: { omitted: ['data/big.bin'] } };
    const some = await pass([skill, { key, value: null, localFiles: [local('a.py')] }], gaps);
    expect(some[1]?.value).toMatchObject({ omitted: ['data/big.bin'] });
    expect(retain).toHaveBeenLastCalledWith({ 'sha-a.py': 'media' }, gaps);
    expect((await pass([skill], gaps)).find(value => value.key === key)?.value).toEqual({ slug: 'brew', files: [], omitted: ['data/big.bin'] });
    const back = await pass([skill, { key, value: null, localFiles: [{ ...local('x'), path: 'data/big.bin' }] }], gaps);
    expect(back[1]?.value).not.toHaveProperty('omitted');
    expect(retain).toHaveBeenLastCalledWith(expect.anything(), {});
    expect(await pass([memory('a.md', 'a')], gaps)).toHaveLength(1);
  });

  it('does not publish an older copy kept because the newer one did not arrive, until it is edited', async () => {
    const retain = vi.fn();
    const held = { ...local('run.sh'), sha256: 'old' };
    const gaps = { brew: { omitted: ['scripts/run.sh'], stale: { 'scripts/run.sh': 'old' } } };
    const upload = vi.fn(async () => 'media');
    const unchanged = await resolveCompanionSkillFiles([{ key, value: null, localFiles: [held] }], { known: () => undefined, upload, gaps, retain });
    expect(upload).not.toHaveBeenCalled();
    expect(unchanged[0]?.value).toEqual({ slug: 'brew', files: [], omitted: ['scripts/run.sh'] });
    expect(retain).toHaveBeenLastCalledWith({}, gaps);
    const edited = await resolveCompanionSkillFiles([{ key, value: null, localFiles: [{ ...held, sha256: 'edited' }] }], { known: () => undefined, upload, gaps, retain });
    expect(edited[0]?.value).toMatchObject({ files: [{ path: 'scripts/run.sh', sha256: 'edited' }] });
    expect(retain).toHaveBeenLastCalledWith({ edited: 'media' }, {});
  });

  it('keeps the list inside one value', async () => {
    const started = performance.now();
    await run(Array.from({ length: 5000 }, (_, index) => local(`${'n'.repeat(60)}${index}.py`)), async file => `media-${file.name}`);
    expect(performance.now() - started).toBeLessThan(1000);
    const many = Array.from({ length: 800 }, (_, index) => local(`${'n'.repeat(60)}${index}.py`));
    const { list } = await run(many, async file => `media-${file.name}`);
    const value = list.value as { files: unknown[]; omitted: string[]; truncated?: boolean };
    expect(Buffer.byteLength(canonicalJson(value))).toBeLessThanOrEqual(COMPANION_VALUE_MAX_BYTES);
    expect(value.omitted.length).toBeGreaterThan(0);
    expect(value.files.length + value.omitted.length === 800 || value.truncated === true).toBe(true);
  });
});

describe('companion store', () => {
  function storeSetup(options: { off?: boolean; noBucket?: boolean; beforeWrite?: () => void; beforeStoreWrite?: () => void } = {}) {
    const prefs = new Map<string, { key: string; value: unknown; revision: number }>();
    const entries = new Map<string, { key: string; revision: number; seq: number; hash: string; size: number; deleted: boolean; value?: unknown; blob?: Buffer }>();
    const bucket = new Map<string, Buffer>();
    const pending = new Map<string, { key: string; expectedRevision: number; hash: string; size: number }>();
    let seq = 0;
    const put = (key: string, expectedRevision: number, next: { value?: unknown; blob?: Buffer; hash: string; size: number }) => {
      const current = entries.get(key)?.revision ?? 0;
      if (current !== expectedRevision) throw rejection(409, 'REVISION_CONFLICT', { revision: current });
      entries.set(key, { key, revision: current + 1, seq: ++seq, deleted: next.value === null && !next.blob, ...next });
      return { revision: current + 1 };
    };
    const { api, calls } = fakeApi((route, method, data) => {
      if (route.startsWith('/companion-store') && options.off) throw rejection(404, 'COMPANION_STORE_DISABLED');
      const query = new URL(`https://chat.invalid${route}`).searchParams;
      const body = data as Record<string, any>;
      if (route === '/preferences') {
        if (method === 'GET') return [...prefs.values()];
        options.beforeWrite?.();
        const current = prefs.get(body.key)?.revision ?? 0;
        if (current !== body.expectedRevision) throw rejection(409, 'REVISION_CONFLICT', { revision: current });
        prefs.set(body.key, { key: body.key, value: body.value, revision: current + 1 });
        return { revision: current + 1 };
      }
      if (route.startsWith('/companion-store/changes')) {
        const after = Number(query.get('after'));
        const list = [...entries.values()].filter(entry => entry.seq > after).sort((a, b) => a.seq - b.seq);
        return { entries: list.map(({ blob, value, seq: at, ...entry }) => ({ ...entry, cursor: String(at),
          ...(blob ? { blob: true } : query.get('values') ? { value } : {}) })), cursor: String(list.at(-1)?.seq ?? after), hasMore: false };
      }
      if (route.startsWith('/companion-store/entry') && method === 'GET') {
        const entry = entries.get(query.get('key')!);
        return entry ? { ...entry, blob: entry.blob ? true : undefined } : { key: query.get('key'), revision: 0, deleted: true };
      }
      if (route === '/companion-store/entry') {
        options.beforeStoreWrite?.();
        options.beforeWrite?.();
        const json = canonicalJson(body.value);
        return put(body.key, body.expectedRevision, { value: body.value, hash: canonicalHash(body.value), size: json.length });
      }
      if (route === '/companion-store/blob' && options.noBucket) throw rejection(503, 'MEDIA_STORAGE_UNAVAILABLE');
      if (route === '/companion-store/blob') {
        pending.set('u1', { key: body.key, expectedRevision: body.expectedRevision, hash: body.hash, size: body.size });
        return { uploadId: 'u1', uploadUrl: 'https://bucket.invalid/u1' };
      }
      if (route === '/companion-store/blob/complete') {
        const upload = pending.get(body.uploadId)!;
        return put(upload.key, upload.expectedRevision, { blob: bucket.get('https://bucket.invalid/u1'), hash: upload.hash, size: upload.size });
      }
      if (route.startsWith('/companion-store/blob')) {
        const entry = entries.get(query.get('key')!)!;
        bucket.set('https://bucket.invalid/get', entry.blob!);
        return { url: 'https://bucket.invalid/get', size: entry.size, hash: entry.hash, revision: entry.revision };
      }
      throw new Error(`unexpected ${method} ${route}`);
    });
    const transfer = {
      putBlob: vi.fn(async (url: string, _type: string, bytes: Buffer) => { bucket.set(url, bytes); }),
      getBlob: vi.fn(async (url: string) => bucket.get(url)!),
    };
    const store = createCompanionStore(api, { enabled: () => true, transfer });
    const { state } = memoryState();
    let values: CompanionPreferenceValue[] = [];
    const log = { warn: vi.fn() };
    const uploader = createCompanionUploader({ api, state, readValues: async () => values, log, store });
    const posts = () => calls.filter(call => call.method === 'POST').map(call => `${call.route} ${(call.data as { key?: string }).key ?? ''}`);
    return { api, store, uploader, state, prefs, entries, transfer, log, posts, setValues: (next: CompanionPreferenceValue[]) => { values = next; } };
  }

  it('does not seal a superseded blob upload and accepts a fresh upload afterwards', async () => {
    const t = storeSetup();
    const row = memory('huge.md', 'x'.repeat(STORE_INLINE_MAX_BYTES + 1));
    t.setValues([row]);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const put = t.transfer.putBlob.getMockImplementation()!;
    t.transfer.putBlob.mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return put(...args);
    });
    const uploading = t.uploader.syncBot('bot', 'actor');
    const rejected = expect(uploading).rejects.toThrow('COMPANION_CHANGED');
    await entered.promise;
    t.uploader.invalidate('bot');
    release.resolve();
    await rejected;
    expect(t.posts()).not.toContain('/companion-store/blob/complete ');
    expect(t.state.bot('bot')?.stored?.[row.key]).toBeUndefined();
    await t.uploader.syncBot('bot', 'actor');
    expect(t.posts()).toContain('/companion-store/blob/complete ');
    expect(t.state.bot('bot')?.stored?.[row.key]).toMatchObject({ local: true });
  });

  it.each(['preference', 'store'] as const)('preserves a late customization in %s', async destination => {
    const config = botProjectMemoryReview({ botId: 'bot', displayName: 'Mia', title: '{{name}} · Review memory',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const key = `companion.automation.v1:${config.id}`;
    const value = (prompt: string) => ({ config: { ...config, prompt }, paused: false });
    const size = destination === 'store' ? COMPANION_VALUE_MAX_BYTES + 1 : 1;
    const local = value('a'.repeat(size));
    const late = value('b'.repeat(size));
    let change: (() => void) | undefined;
    const t = storeSetup({ beforeWrite: () => change?.() });
    t.prefs.set(key, { key, value: value(config.prompt), revision: 1 });
    t.state.update('bot', 'actor', state => {
      state.restoreBlockedKeys = [key];
      state.automationRestoreIssues = { [key]: 'retired-review' };
      state.prefs[key] = { local: true, revision: 1, hash: canonicalHash(local) };
    });
    t.setValues([{ key, value: local, customReview: true }]);
    change = () => {
      change = undefined;
      if (destination === 'preference') t.prefs.set(key, { key, revision: 2, value: late });
      else {
        const wrapped = { companionStore: 1, prefRevision: 1, value: late };
        t.entries.set(key, { key, seq: 1, revision: 1, deleted: false, value: wrapped,
          hash: canonicalHash(wrapped), size: canonicalJson(wrapped).length });
      }
    };
    await expect(t.uploader.syncBot('bot', 'actor')).rejects.toThrow('REVISION_CONFLICT');
    const writes = t.posts().length;
    await t.uploader.syncBot('bot', 'actor');
    expect(t.posts()).toHaveLength(writes);
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toEqual(late);
    expect(t.state.bot('bot')?.restoreBlockedKeys).toContain(key);
    t.prefs.set(key, { key, revision: 3, value: value(config.prompt) });
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(1);
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toEqual(local);
    expect(t.state.bot('bot')?.restoreBlockedKeys ?? []).not.toContain(key);
  });

  it.each(['COMPANION_STORE_QUOTA', 'COMPANION_STORE_DISABLED'])('continues past a guarded review rejected with %s', async code => {
    const config = botProjectMemoryReview({ botId: 'bot', displayName: 'Mia', title: '{{name}} · Review memory',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const key = `companion.automation.v1:${config.id}`;
    const fail = vi.fn((): void => { throw rejection(code === 'COMPANION_STORE_DISABLED' ? 404 : 413, code); });
    const t = storeSetup({ beforeStoreWrite: fail });
    const source = { config, paused: false };
    t.prefs.set(key, { key, value: source, revision: 1 });
    t.state.update('bot', 'actor', state => {
      state.restoreBlockedKeys = [key];
      state.automationRestoreIssues = { [key]: 'retired-review' };
    });
    const value = { config: { ...config, prompt: 'a'.repeat(COMPANION_VALUE_MAX_BYTES) }, paused: false };
    t.setValues([{ key, value, customReview: true }, profile('next')]);
    fail.mockImplementationOnce(() => { throw rejection(503, 'UNAVAILABLE'); });
    await expect(t.uploader.syncBot('bot', 'actor', 1)).rejects.toThrow('UNAVAILABLE');
    expect(t.state.bot('bot')?.restoreBlockedKeys).toContain(key);
    expect(t.prefs.has(profile('next').key)).toBe(false);
    expect(await t.uploader.syncBot('bot', 'actor', 1)).toBe(1);
    expect(t.prefs.get(profile('next').key)?.value).toEqual(profile('next').value);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    await expect(t.uploader.syncBot('bot', 'actor', Infinity, { requireAll: true })).rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
    expect(fail).toHaveBeenCalledTimes(code === 'COMPANION_STORE_QUOTA' ? 2 : 3);
    expect(t.prefs.get(key)?.value).toEqual(source);
    expect(t.state.bot('bot')?.restoreBlockedKeys).toContain(key);
    fail.mockImplementation(() => undefined);
    const edited = { ...value, config: { ...value.config, prompt: value.config.prompt + ' edited' } };
    t.setValues([{ key, value: edited, customReview: true }, profile('next')]);
    expect(await t.uploader.syncBot('bot', 'actor', Infinity, { requireAll: true })).toBe(1);
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toEqual(edited);
    expect(t.state.bot('bot')?.restoreBlockedKeys ?? []).not.toContain(key);
  });

  it('keeps a memory too large for the preferences in the store, and a restore reads it back', async () => {
    const t = storeSetup();
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    expect([...t.prefs.keys()]).toEqual(['companion.profile.v1']);
    expect([...t.entries.keys()]).toEqual(['companion.memory.v1:big.md']);
    const restored = await readCompanionRows(t.api, t.store, 'actor');
    expect(restored.map(row => [row.key, row.value])).toEqual([[profile('soul').key, profile('soul').value], [big.key, big.value]]);
    const before = t.posts().length;
    await t.uploader.syncBot('bot', 'actor');
    expect(t.posts()).toHaveLength(before);
    t.setValues([profile('soul'), memory('big.md', 'small again')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(big.key)?.deleted).toBe(true);
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === big.key)?.value).toEqual(memory('big.md', 'small again').value);
  });

  it('still refuses a hand-over to a computer that cannot read the store', async () => {
    const t = storeSetup();
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true }))
      .rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).resolves.toBe(0);
  });

  it('still clears the store copy of a shrunk value during a hand-over limited to the preferences', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul'), memory('big.md', 'small now')]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true });
    expect(t.entries.get(key)?.deleted).toBe(true);
    expect(t.prefs.get(key)?.value).toEqual(memory('big.md', 'small now').value);
  });

  it('clears a store copy left behind while the store was off before handing over', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.deleted).toBe(false);
    options.off = false;
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    expect(t.entries.get(key)?.deleted).toBe(true);
  });

  it('sends a deletion through the preferences when the store is off', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.prefs.has(key)).toBe(false);
    options.off = true;
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    expect(t.prefs.get(key)).toMatchObject({ value: null });
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).resolves.toBe(0);
  });

  it('gives a deletion completed in the store a preference tombstone too', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.deleted).toBe(true);
    expect(t.prefs.get(key)).toMatchObject({ value: null });
  });

  it('clears a stale store value under a key this computer deleted while the store was off', async () => {
    const options = { off: true };
    const t = storeSetup(options);
    const key = 'companion.memory.v1:big.md';
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.entries.set(key, { key, revision: 1, seq: 1, hash: canonicalHash(big.value), size: 70_000, deleted: false, value: { companionStore: 1, prefRevision: 1, value: big.value } });
    t.prefs.set(key, { key, value: null, revision: 2 });
    t.state.update('bot', 'actor', entry => { entry.prefs[key] = { hash: canonicalHash(null), revision: 2, local: true }; entry.prefsSeeded = true; });
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = false;
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    expect(t.entries.get(key)?.deleted).toBe(true);
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toBeNull();
  });

  it('fails a complete sync when the store goes off part way and a large value is left', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    t.setValues([profile('soul'), memory('a.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    t.setValues([profile('soul'), memory('a.md', 'small'), memory('b.md', 'y'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
  });

  it('lets a newer preference deletion win over an older large store value', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    t.prefs.set(key, { key, value: null, revision: 1 });
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toBeNull();
  });

  it('asks the store again before a restore instead of trusting a switch-off pause', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    expect((await readCompanionRows(t.api, t.store, 'actor')).some(row => row.key === big.key)).toBe(false);
    options.off = false;
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === big.key)?.value).toEqual(big.value);
  });

  it('rewrites a large value restored after a shrink made while the store was off', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = false;
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === big.key)?.value).toEqual(big.value);
  });

  it('fails a complete sync of an unchanged store-only value once the store is off', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
  });

  it('rewrites a same-content store row that predates the current preference row after a conflict', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.entries.set(key, { key, revision: 1, seq: 1, hash: 'h', size: 70_000, deleted: false, value: { companionStore: 1, prefRevision: 0, value: big.value } });
    t.prefs.set(key, { key, value: { filename: 'big.md', content: 'small' }, revision: 2 });
    t.state.update('bot', 'actor', entry => { entry.storeSeeded = true; });
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toEqual(big.value);
  });

  it('asks the store again for a take-over check, not for periodic reads', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    expect(await readCompanionValue(t.api, t.store, 'actor', big.key)).toBeUndefined();
    options.off = false;
    expect(await readCompanionValue(t.api, t.store, 'actor', big.key)).toBeUndefined();
    expect((await readCompanionValue(t.api, t.store, 'actor', big.key, { probe: true }))?.value).toEqual(big.value);
  });

  it('rewrites the original small value when it comes back from the store while the store is off', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const small = memory('big.md', 'small');
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), small]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    t.setValues([profile('soul'), small]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).resolves.toBe(0);
    options.off = false;
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === small.key)?.value).toEqual(small.value);
  });

  it('writes a large value over the preference row as it is now, not as first seen', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    t.prefs.set(key, { key, value: { filename: 'big.md', content: 'late' }, revision: 5 });
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toEqual(big.value);
  });

  it('keeps a later large value written over the preference row this computer restored', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    const late = memory('big.md', 'z'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.prefs.set(key, { key, value: { filename: 'big.md', content: 'small' }, revision: 1 });
    t.state.update('bot', 'actor', entry => { entry.prefs[key] = { hash: canonicalHash({ filename: 'big.md', content: 'small' }), revision: 1, local: true }; });
    t.entries.set(key, { key, revision: 1, seq: 1, hash: 'late', size: 70_000, deleted: false, value: { companionStore: 1, prefRevision: 1, value: late.value } });
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.deleted).toBe(false);
  });

  it('advances an existing tombstone when a recreated store value is deleted again', async () => {
    const options = { off: false };
    const t = storeSetup(options);
    const key = 'companion.memory.v1:big.md';
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    options.off = true;
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true });
    options.off = false;
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === key)?.value).toBeNull();
  });

  it('does not write an unchanged large value back over a late change from the previous home', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    t.prefs.set(key, { key, value: { filename: 'big.md', content: 'late' }, revision: 3 });
    t.entries.set(key, { ...t.entries.get(key)!, revision: 2, deleted: true, value: undefined });
    t.state.update('bot', 'actor', entry => { entry.prefsSeeded = false; entry.storeSeeded = false; });
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.deleted).toBe(true);
  });

  it('keeps a value written meanwhile when clearing an old store copy meets a conflict', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    const late = memory('big.md', 'z'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.entries.set(key, { ...t.entries.get(key)!, revision: 2, value: { companionStore: 1, prefRevision: 1, value: late.value } });
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.deleted).toBe(false);
  });

  it('does not let a hand-over to a preference-only reader skip a later store value', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    t.entries.set(key, { key, revision: 1, seq: 9, hash: 'late', size: 70_000, deleted: false, value: { companionStore: 1, prefRevision: 1, value: { content: 'late' } } });
    t.state.update('bot', 'actor', entry => { entry.storeSeeded = false; });
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true }))
      .rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
  });

  it('lets a hand-over to a preference-only reader through once a later edit overtakes the store value', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    t.entries.set(key, { key, revision: 1, seq: 9, hash: 'late', size: 70_000, deleted: false, value: { companionStore: 1, prefRevision: 1, value: { content: 'late' } } });
    t.state.update('bot', 'actor', entry => { entry.storeSeeded = false; });
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true }))
      .rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
    t.setValues([profile('soul'), memory('big.md', 'edited')]);
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true }))
      .resolves.toBeGreaterThanOrEqual(0);
  });

  it('does not read a value shrinking back into the preferences during a restore as deleted', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    const big = 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000);
    t.entries.set(key, { key, revision: 1, seq: 1, hash: 'big', size: big.length, deleted: false, value: { companionStore: 1, prefRevision: 0, value: { content: big } } });
    let raced = false;
    const racing = (async (...args: Parameters<typeof t.api>) => {
      const result = await t.api(...args);
      if (!raced) {
        raced = true;
        t.prefs.set(key, { key, value: { content: 'small' }, revision: 1 });
        t.entries.set(key, { key, revision: 2, seq: 2, hash: 'deleted', size: 0, deleted: true });
      }
      return result;
    }) as typeof t.api;
    const store = createCompanionStore(racing, { enabled: () => true, transfer: t.transfer });
    const rows = await readCompanionRows(racing, store, 'actor');
    expect(rows.find(row => row.key === key)?.value).toEqual({ content: 'small' });
  });

  it('claims a bucket copy a newer preference here overtook, so a later hand-over is not blocked', async () => {
    const t = storeSetup();
    const key = 'companion.memory.v1:big.md';
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(STORE_INLINE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.entries.get(key)?.blob).toBeDefined();
    const markForeign = () => t.state.update('bot', 'actor', entry => {
      entry.stored = { ...entry.stored, [key]: { ...entry.stored![key]!, local: undefined } };
      entry.storeSeeded = false;
    });
    markForeign();
    t.setValues([profile('soul'), memory('big.md', 'small')]);
    await t.uploader.syncBot('bot', 'actor');
    markForeign();
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true, preferencesOnly: true }))
      .resolves.toBeGreaterThanOrEqual(0);
    expect(t.entries.get(key)?.deleted).toBe(true);
  });

  it('passes a deletion of a value kept only in the store to the next restore', async () => {
    const t = storeSetup();
    const big = memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000));
    t.setValues([profile('soul'), big]);
    await t.uploader.syncBot('bot', 'actor');
    t.setValues([profile('soul')]);
    await t.uploader.syncBot('bot', 'actor');
    expect((await readCompanionRows(t.api, t.store, 'actor')).find(row => row.key === big.key))
      .toMatchObject({ value: null });
  });

  it('sends a value over the inline limit through the bucket and checks it on the way back', async () => {
    const t = storeSetup();
    const huge = memory('huge.md', 'y'.repeat(STORE_INLINE_MAX_BYTES + 10_000));
    t.setValues([huge]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.posts()).toEqual(['/companion-store/blob companion.memory.v1:huge.md', '/companion-store/blob/complete ']);
    expect((await readCompanionRows(t.api, t.store, 'actor')).map(row => row.value)).toEqual([huge.value]);
    t.entries.get(huge.key)!.blob = Buffer.from(canonicalJson({ ...huge.value as object, content: 'tampered' }));
    t.entries.get(huge.key)!.size = t.entries.get(huge.key)!.blob!.length;
    await expect(readCompanionRows(t.api, t.store, 'actor')).rejects.toThrow('COMPANION_BLOB_MISMATCH');
  });

  it('skips a value the store can never take, once, and still refuses a hand-over without it', async () => {
    const t = storeSetup({ noBucket: true });
    t.setValues([profile('soul'), memory('huge.md', 'y'.repeat(STORE_INLINE_MAX_BYTES + 10_000))]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.log.warn).toHaveBeenCalledWith('Companion value too large to upload; skipped', expect.objectContaining({ code: 'MEDIA_STORAGE_UNAVAILABLE' }));
    const asked = t.posts().length;
    await t.uploader.syncBot('bot', 'actor');
    expect(t.posts()).toHaveLength(asked);
    await expect(t.uploader.syncBot('bot', 'actor', Number.POSITIVE_INFINITY, { requireAll: true })).rejects.toThrow('COMPANION_VALUE_TOO_LARGE');
  });

  it('carries on with preferences only when the server has the store switched off', async () => {
    const t = storeSetup({ off: true });
    t.setValues([profile('soul'), memory('big.md', 'x'.repeat(COMPANION_VALUE_MAX_BYTES + 1000))]);
    await t.uploader.syncBot('bot', 'actor');
    expect(t.store.active()).toBe(false);
    expect([...t.prefs.keys()]).toEqual(['companion.profile.v1']);
    expect(t.log.warn).toHaveBeenCalledWith('Companion value too large to upload; skipped', expect.anything());
    expect((await readCompanionRows(t.api, t.store, 'actor')).map(row => row.key)).toEqual(['companion.profile.v1']);
  });
});

describe('companion session clear boundary sync', () => {
  it('uploads companion.session-clear.v1 monotonically and never tombstones it when omitted locally', async () => {
    const t = setup();
    t.setValues([profile('soul'), { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 5_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(2);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)).toEqual({
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 5_000 },
      revision: 1,
    });

    t.setValues([profile('soul')]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)?.value).toEqual({ clearedAtMs: 5_000 });

    t.setValues([profile('soul'), { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 8_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(1);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)).toEqual({
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 8_000 },
      revision: 2,
    });
  });

  it('keeps a newer server clear boundary across seeded cycles and advances once local clear passes it', async () => {
    const t = setup([{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 9_000 }, revision: 3 }]);
    t.setValues([{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 4_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    expect(t.writes()).toEqual([]);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)?.value).toEqual({ clearedAtMs: 9_000 });

    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    expect(t.writes()).toEqual([]);

    t.setValues([{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 12_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(1);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)).toEqual({
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 12_000 },
      revision: 4,
    });
  });

  it('does not regress a newer server clear boundary on a 409 revision conflict or subsequent syncs', async () => {
    const t = setup();
    t.setValues([{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 2_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(1);

    t.rows.set(COMPANION_SESSION_CLEAR_KEY, {
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 7_000 },
      revision: 2,
    });
    t.setValues([{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 5_000 } }]);
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)).toEqual({
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 7_000 },
      revision: 2,
    });

    const writesAfterConflict = t.writes().length;
    expect(await t.uploader.syncBot('bot', 'actor')).toBe(0);
    expect(t.writes()).toHaveLength(writesAfterConflict);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)?.value).toEqual({ clearedAtMs: 7_000 });
  });

  it('guards un-owned legacy state without cached clearedAtMs from overwriting a newer server clear boundary', async () => {
    const t = setup();
    t.rows.set(COMPANION_SESSION_CLEAR_KEY, {
      key: COMPANION_SESSION_CLEAR_KEY,
      value: { clearedAtMs: 10_000 },
      revision: 2,
    });
    t.state.update('bot', 'actor', entry => {
      entry.prefsSeeded = true;
      entry.prefs[COMPANION_SESSION_CLEAR_KEY] = { hash: canonicalHash({ clearedAtMs: 10_000 }), revision: 2 };
    });
    const { api, calls } = fakeApi((route, method, data) => {
      if (route.startsWith('/preferences') && method === 'GET') return [...t.rows.values()];
      const body = data as { key: string; expectedRevision: number; value: unknown };
      const current = t.rows.get(body.key)?.revision ?? 0;
      if (current !== body.expectedRevision) throw rejection(409, 'REVISION_CONFLICT', { revision: current });
      t.rows.set(body.key, { key: body.key, value: body.value, revision: current + 1 });
      return { revision: current + 1 };
    });
    const uploader = createCompanionUploader({
      api,
      state: t.state,
      readValues: async () => [{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 3_000 } }],
    });
    expect(await uploader.syncBot('bot', 'actor')).toBe(0);
    expect(calls.filter(call => call.method === 'POST')).toEqual([]);
    expect(t.rows.get(COMPANION_SESSION_CLEAR_KEY)?.value).toEqual({ clearedAtMs: 10_000 });
    expect(t.state.bot('bot')?.prefs[COMPANION_SESSION_CLEAR_KEY]?.clearedAtMs).toBe(10_000);
  });
});
