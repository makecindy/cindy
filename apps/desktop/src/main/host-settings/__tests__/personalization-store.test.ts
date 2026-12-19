import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPersonalizationStore, initializePersonalization } from '../personalization-store.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-store-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('personalization storage', () => {
  const create = () => createPersonalizationStore(() => path.join(root, 'prompt.json'), () => 'owner');

  it('imports a late legacy value when no cloud save occurred', async () => {
    const store = create();
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { initialized: false } });
    expect((await store.migrate('legacy')).value.userPrompt).toBe('legacy');
  });

  it('imports legacy content once, including after an explicit empty save', async () => {
    const store = create();
    expect((await store.migrate('legacy')).value.userPrompt).toBe('legacy');
    const snapshot = store.inspect();
    if (snapshot.status !== 'ready') throw new Error('unreadable');
    await store.save('', { expectedRevision: snapshot.revision });
    expect((await store.migrate('stale legacy')).value.userPrompt).toBe('');
  });

  it('skips the runtime mutation when a save repeats the stored prompt', async () => {
    const store = create();
    await store.migrate('original');
    const snapshot = store.inspect();
    if (snapshot.status !== 'ready') throw new Error('unreadable');
    const first = await store.save('same prompt', { expectedRevision: snapshot.revision });
    const changed = vi.fn();
    store.onChanged(changed);
    const second = await store.save('same prompt', { expectedRevision: first.revision });
    expect(second.revision).toBe(first.revision);
    expect(changed).not.toHaveBeenCalled();
    const third = await store.save('different prompt', { expectedRevision: second.revision });
    expect(third.revision).not.toBe(first.revision);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  });

  it('runs beforePublish when a repeated save carries a publish hook', async () => {
    const store = create();
    await store.migrate('original');
    const snapshot = store.inspect();
    if (snapshot.status !== 'ready') throw new Error('unreadable');
    const first = await store.save('same prompt', { expectedRevision: snapshot.revision });
    const hooked = vi.fn();
    const second = await store.save('same prompt', {
      expectedRevision: first.revision,
      beforePublish: async () => { hooked(); },
    });
    expect(hooked).toHaveBeenCalledTimes(1);
    expect(second.revision).toBe(first.revision);
  });

  it('serializes competing migrations and rejects a stale revision', async () => {
    const a = create();
    const b = create();
    await Promise.all([a.migrate('first'), b.migrate('second')]);
    const initial = a.inspect();
    if (initial.status !== 'ready') throw new Error('unreadable');
    const results = await Promise.allSettled([
      a.save('one', { expectedRevision: initial.revision }),
      b.save('two', { expectedRevision: initial.revision }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  });

  it('does not write when authorization is revoked before publication', async () => {
    const store = create();
    await store.migrate('original');
    const snapshot = store.inspect();
    if (snapshot.status !== 'ready') throw new Error('unreadable');
    const changed = vi.fn();
    store.onChanged(changed);
    let allowed = true;
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const atPublish = new Promise<void>(resolve => { entered = resolve; });
    const saving = store.save('replacement', {
      expectedRevision: snapshot.revision,
      assertCurrent: () => { if (!allowed) throw new Error('revoked'); },
      beforePublish: async () => { entered(); await paused; },
    });
    await atPublish;
    allowed = false;
    release();
    await expect(saving).rejects.toThrow('revoked');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: 'original' } });
    expect(changed).not.toHaveBeenCalled();
  });

  it('retains legacy text longer than the current editing limit', async () => {
    const legacy = 'x'.repeat(9000);
    const store = create();
    await store.migrate(legacy);
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: legacy } });
    expect(() => store.save(legacy, { expectedRevision: 'unused' })).toThrow('USER_PROMPT_TOO_LONG');
  });

  it('imports an old client after an empty client initialized provisionally', async () => {
    const store = create();
    await store.migrate(null);
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: '', migrationState: 'provisional' } });
    await store.migrate('old desktop');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: 'old desktop', migrationState: 'imported' } });
    await store.migrate('different browser');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: 'old desktop' } });
  });

  it('does not overwrite a user edit when a legacy client arrives later', async () => {
    const store = create();
    const provisional = await store.migrate(null);
    await store.save('user edit', { expectedRevision: provisional.revision });
    await store.migrate('old desktop');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: 'user edit', migrationState: 'modified' } });
  });

  it('preserves a first cloud edit when legacy data arrives and rejects stale writes', async () => {
    const store = create();
    const snapshot = store.inspect();
    if (snapshot.status !== 'ready') throw new Error('unreadable');
    expect(fs.existsSync(path.join(root, 'prompt.json'))).toBe(false);
    await store.save('new', { expectedRevision: snapshot.revision });
    expect((await store.migrate('legacy')).value.userPrompt).toBe('new');
    await expect(store.save('stale', { expectedRevision: snapshot.revision })).rejects.toThrow();
  });

  it('rejects saves without a revision at runtime', async () => {
    const store = create();
    await store.migrate('legacy');
    expect(() => store.save('new', { expectedRevision: '' })).toThrow('USER_PROMPT_REVISION_REQUIRED');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { userPrompt: 'legacy' } });
  });

  it('retains uninitialized state when legacy data cannot be read, and retries', async () => {
    const store = create();
    await expect(initializePersonalization(store, async () => { throw new Error('unreadable'); }, () => {})).rejects.toThrow('unreadable');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { initialized: false } });
    expect((await initializePersonalization(store, async () => 'legacy', () => {})).value.userPrompt).toBe('legacy');
  });

  it('does not migrate an old owner after an asynchronous read', async () => {
    const store = create();
    let current = true;
    await expect(initializePersonalization(store, async () => { current = false; return 'old'; }, () => {
      if (!current) throw new Error('OWNER_CHANGED');
    })).rejects.toThrow('OWNER_CHANGED');
    expect(store.inspect()).toMatchObject({ status: 'ready', value: { initialized: false } });
  });

  it('keeps a failed migration retryable after a storage error', async () => {
    const file = path.join(root, 'prompt.json');
    fs.mkdirSync(file);
    const store = create();
    await expect(initializePersonalization(store, async () => 'legacy', () => {})).rejects.toThrow('PERSONALIZATION_UNREADABLE');
    fs.rmdirSync(file);
    expect((await initializePersonalization(store, async () => 'legacy', () => {})).value.userPrompt).toBe('legacy');
  });
});
