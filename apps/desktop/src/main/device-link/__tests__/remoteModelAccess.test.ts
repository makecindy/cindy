import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: vi.fn(), ownerScopedUserDataPath: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../ownerContext.js', () => ({ ownerScopedPath: (name: string) => path.join(root, owner, name) }));
vi.mock('../../maker-host/logger-adapter.js', () => { const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log }; return { desktopMakerLogger: log, createMakerLogger: () => log }; });
import { setProviderDisabled } from '../../maker-host/model-disable-store';
vi.mock('../providerShareAvailabilityPolicy.js', () => ({ withAvailabilityPolicyMutation: (_id: string, work: () => Promise<unknown>) => work() }));
import * as locks from '../crossProcessLock';
import { createRemoteModelAccessStore } from '../remoteModelAccess';
import { setMergedProviderPoolResolver } from '../../maker-host/mergedProviderPool';
import { isRemoteModelSelection } from '../../../shared/remoteModelAccess';

let root: string;
let owner: string;
const filePath = () => path.join(root, owner, 'models.json');
const make = () => createRemoteModelAccessStore({ filePath, scopeKey: () => owner });
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-models-')); owner = 'a'; });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('remote model permissions', () => {
  it('takes the pool range for a merged connection and keeps its own share members and stop', async () => {
    const store = make();
    const ok = () => {};
    await store.set('openai', ['model-a', 'model-c'], undefined, ok);
    await store.set('old-openai', ['model-b'], undefined, ok);
    await store.set('old-openai', ['model-c'], 'guest', ok);
    setMergedProviderPoolResolver((id) => (id === 'old-openai' ? 'openai' : undefined));
    try {
      expect(store.allows('old-openai', 'model-a')).toBe(true);
      expect(store.allows('old-openai', 'model-b')).toBe(false);
      expect(store.read('old-openai').models).toEqual(['model-a', 'model-c']);
      expect(store.allows('old-openai', 'model-c', 'guest')).toBe(true);
      expect(store.allows('old-openai', 'model-a', 'guest')).toBe(false);
      expect(store.read('old-openai', 'guest').models).toEqual(['model-c']);
      setProviderDisabled('old-openai', true);
      expect(store.allows('old-openai', 'model-a')).toBe(false);
      expect(store.allowsDelegatedExecution('old-openai', 'model-c', 'guest')).toBe(false);
      expect(store.allows('openai', 'model-a')).toBe(true);
      setProviderDisabled('old-openai', false);
    } finally { setMergedProviderPoolResolver(null); }
    expect(store.allows('old-openai', 'model-b')).toBe(true);
  });
  it('keeps denying an unreadable merged-connection rule across pool inheritance and later writes', async () => {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify({ providers: { openai: { models: ['model-a'], members: {} }, 'old-openai': { members: null } } }));
    const store = make();
    setMergedProviderPoolResolver((id) => (id === 'old-openai' ? 'openai' : undefined));
    try {
      expect(store.allows('old-openai', 'model-a')).toBe(false);
      expect(store.allows('old-openai', 'model-a', 'guest')).toBe(false);
      expect(store.allowsDelegatedExecution('old-openai', 'model-a', 'guest')).toBe(false);
      await store.set('anthropic', ['claude'], undefined, () => {});
      expect(make().allows('old-openai', 'model-a')).toBe(false);
      expect(store.allows('openai', 'model-a')).toBe(true);
      await store.set('old-openai', ['model-a'], 'guest', () => {});
      expect(store.allows('old-openai', 'model-a', 'guest')).toBe(true);
    } finally { setMergedProviderPoolResolver(null); }
  });
  it('preserves an existing disable across reload, denies owner/guest/delegated calls, and recovers on enable', () => {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    const prefs = path.join(root, owner, 'model-disable-prefs.json');
    const original = JSON.stringify({ disabledProviders: { p: true }, disabledModels: {} });
    fs.writeFileSync(prefs, original);
    const store = make();
    const permissions = () => [store.allows('p', 'large'), store.allows('p', 'large', 'alice'),
      store.allowsDelegatedExecution('p', 'large', 'alice')];
    expect(permissions()).toEqual([false, false, false]);
    expect(make().allows('p', 'large')).toBe(false);
    expect(fs.readFileSync(prefs, 'utf8')).toBe(original);
    expect(store.allows('q', 'large')).toBe(true);
    setProviderDisabled('p', false);
    expect(permissions()).toEqual([true, true, true]);
    setProviderDisabled('p', true);
    expect(permissions()).toEqual([false, false, false]);
  });
  it('keeps legacy access and future models open, distinguishes an empty grant, and restores inherited defaults', async () => {
    const store = make();
    expect(store.allows('p', 'future')).toBe(true);
    await store.set('p', [], undefined, () => {});
    expect(make().allows('p', 'future')).toBe(false);
    await store.set('p', null, undefined, () => {});
    expect(make().allows('p', 'future')).toBe(true);
  });
  it('intersects individual selections with the remote ceiling without changing other people or providers', async () => {
    const store = make();
    await store.set('p', ['small', 'large'], undefined, () => {});
    await store.set('p', ['small', 'future'], 'alice', () => {});
    await store.set('p', ['large'], 'bob', () => {});
    expect([store.allows('p', 'small', 'alice'), store.allows('p', 'large', 'alice'), store.allows('p', 'future', 'alice')]).toEqual([true, false, false]);
    expect(store.allows('p', 'large', 'bob')).toBe(true);
    expect(store.allows('p', 'large', 'new-person')).toBe(true);
    expect(store.allows('q', 'future', 'alice')).toBe(true);
    await store.set('p', ['small'], undefined, () => {});
    expect(store.allows('p', 'large', 'bob')).toBe(false);
    await store.set('p', null, 'alice', () => {});
    expect(make().read('p', 'alice').models).toBeNull();
  });
  it('isolates accounts and retains each account’s permissions after reopening', async () => {
    const store = make();
    await store.set('p', [], undefined, () => {});
    owner = 'b';
    expect(store.allows('p', 'large')).toBe(true);
    await store.set('p', ['large'], 'alice', () => {});
    owner = 'a';
    expect(store.allows('p', 'large')).toBe(false);
    owner = 'b';
    expect(make().allows('p', 'small', 'alice')).toBe(false);
  });
  it('merges concurrent scope changes instead of overwriting another person’s selection', async () => {
    await Promise.all([make().set('p', ['small'], 'alice', () => {}), make().set('p', ['large'], 'bob', () => {})]);
    expect(make().read('p', 'alice').models).toEqual(['small']);
    expect(make().read('p', 'bob').models).toEqual(['large']);
  });
  it('fails closed on damaged permissions and preserves the file for recovery', async () => {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), '{broken');
    const store = make();
    expect(store.allows('p', 'large')).toBe(false);
    await expect(store.set('p', ['large'], undefined, () => {})).rejects.toThrow();
    expect(fs.readFileSync(filePath(), 'utf8')).toBe('{broken');
    fs.writeFileSync(filePath(), JSON.stringify({ providers: { p: { models: 'invalid', members: {} } } }));
    expect(make().allows('p', 'large')).toBe(false);
  });
  it('rejects an account change while waiting for the write lock', async () => {
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (_file, _options, task) => { owner = 'b'; return task({ held: true }); });
    await expect(make().set('p', [], undefined, () => {})).rejects.toThrow();
    expect(fs.existsSync(filePath())).toBe(false);
  });
  it('finishes a committed grant with the owner guard after its caller stops', async () => {
    let installed = true;
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (_file, _options, task) => {
      const result = await task({ held: true }); installed = false; return result;
    });
    const store = make();
    const notified = vi.fn();
    store.subscribe(notified);
    await expect(store.set('p', [], 'member', () => {
      if (!installed) throw new Error('REVOKED');
    }, undefined, () => { if (owner !== 'a') throw new Error('OWNER_CHANGED'); })).resolves.toMatchObject({ models: [] });
    expect(make().allows('p', 'large', 'member')).toBe(false);
    expect(notified).toHaveBeenCalledTimes(1);
  });
  it('still refuses a stopped caller before the grant is written', async () => {
    let installed = true;
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (_file, _options, task) => {
      installed = false; return task({ held: true });
    });
    await expect(make().set('p', [], 'member', () => {
      if (!installed) throw new Error('REVOKED');
    }, undefined, () => undefined)).rejects.toThrow('REVOKED');
    expect(fs.existsSync(filePath())).toBe(false);
  });
  it('does not read or notify a new owner after the committed write', async () => {
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (_file, _options, task) => {
      const result = await task({ held: true }); owner = 'b'; return result;
    });
    const store = make();
    const notified = vi.fn();
    store.subscribe(notified);
    await expect(store.set('p', [], 'member', () => undefined, undefined, () => {
      if (owner !== 'a') throw new Error('OWNER_CHANGED');
    })).rejects.toThrow('OWNER_CHANGED');
    expect(notified).not.toHaveBeenCalled();
  });
  it('persists member budgets atomically, preserves them for older clients, and keeps the owner exempt', async () => {
    const policy = { rules: [{ id: 'a', models: ['astra'], maxPercent: 30 }], recommendedModel: 'terra', basis: 'member-input-output-7d' as const, enabled: false };
    await make().set('p', null, 'alice', () => {}, policy);
    expect(make().read('p', 'alice').memberBudget).toEqual(policy);
    expect(make().read('p').memberBudget).toBeNull();
    expect(make().read('p', 'bob').memberBudget).toBeNull();
    await make().set('p', ['astra', 'terra'], 'alice', () => {});
    expect(make().read('p', 'alice').memberBudget).toEqual(policy);
    await make().set('p', null, 'alice', () => {}, null);
    expect(make().read('p', 'alice').memberBudget).toBeNull();
  });
  it('denies damaged member rules without changing owner access', () => {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify({ providers: { p: { members: {}, budgets: [] } } }));
    expect(make().allows('p', 'astra', 'alice')).toBe(false);
    expect(make().allowsDelegatedExecution('p', 'astra', 'alice')).toBe(false);
    expect(make().allows('p', 'astra')).toBe(true);
  });
  it('withdraws delegated eligibility for a live budget and restores it when disabled', async () => {
    const store = make();
    const policy = { rules: [{ id: 'a', models: ['astra'], maxPercent: 30 }], recommendedModel: 'terra', basis: 'member-input-output-7d' as const, enabled: true };
    const eligibility: boolean[] = [];
    store.subscribe(() => { eligibility.push(store.allowsDelegatedExecution('p', 'astra', 'alice')); });
    expect(store.allowsDelegatedExecution('p', 'astra', 'alice')).toBe(true);
    await store.set('p', null, 'alice', () => {}, policy);
    expect(make().allowsDelegatedExecution('p', 'astra', 'alice')).toBe(false);
    expect(store.allows('p', 'astra', 'alice')).toBe(true);
    expect(store.allowsDelegatedExecution('p', 'astra', 'bob')).toBe(true);
    await store.set('p', null, 'alice', () => {}, { ...policy, enabled: false });
    expect(eligibility).toEqual([false, true]);
    await store.set('p', [], 'alice', () => {});
    expect(store.allowsDelegatedExecution('p', 'astra', 'alice')).toBe(false);
  });
  it.each([{}, ['x', 'x'], [''], [' x'], [42], Array(4097).fill('m')])('refuses malformed model selections %#', (value) => {
    expect(isRemoteModelSelection(value)).toBe(false);
  });
  it('persists member 30d token limits independently of models and budgets and withdraws delegated execution', async () => {
    const store = make();
    const budget = { rules: [{ id: 'a', models: ['astra'], maxPercent: 30 }], recommendedModel: 'terra', basis: 'member-input-output-7d' as const, enabled: false };
    const limit = { basis: 'member-input-output-30d' as const, enabled: true, maxTokens: 50_000_000 };
    await store.set('p', ['astra'], 'alice', () => {}, budget);
    expect(store.read('p', 'alice').memberTokenLimit).toBeNull();
    expect(store.allowsDelegatedExecution('p', 'astra', 'alice')).toBe(true);
    await store.setTokenLimit('p', 'alice', limit, () => {});
    expect(make().read('p', 'alice')).toMatchObject({ models: ['astra'], memberBudget: budget, memberTokenLimit: limit });
    expect(make().read('p', 'bob').memberTokenLimit).toBeNull();
    expect(make().read('p').memberTokenLimit).toBeNull();
    expect(make().allowsDelegatedExecution('p', 'astra', 'alice')).toBe(false);
    expect(make().allows('p', 'astra', 'alice')).toBe(true);
    await store.set('p', null, 'alice', () => {}, null);
    expect(make().read('p', 'alice').memberTokenLimit).toEqual(limit);
    await store.setTokenLimit('p', 'alice', null, () => {});
    expect(make().read('p', 'alice').memberTokenLimit).toBeNull();
    expect(make().allowsDelegatedExecution('p', 'astra', 'alice')).toBe(true);
  });
  it('denies damaged member token limit rules without changing owner access', () => {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify({ providers: { p: { members: {}, tokenLimits: { alice: { maxTokens: -1 } } } } }));
    expect(make().allows('p', 'astra', 'alice')).toBe(false);
    expect(make().allowsDelegatedExecution('p', 'astra', 'alice')).toBe(false);
    expect(make().allows('p', 'astra')).toBe(true);
  });
});
