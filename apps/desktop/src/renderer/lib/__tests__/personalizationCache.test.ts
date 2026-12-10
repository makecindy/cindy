import { describe, expect, it, vi } from 'vitest';
import { createPersonalizationCache } from '../personalizationCache';
import type { PersonalizationBridge, PersonalizationWire } from '../../../shared/personalizationStore';

const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
const wire = (userPrompt: string): PersonalizationWire => ({ initialized: true, userPrompt, revision: userPrompt || 'empty', acceptsLegacy: false });

describe('personalization cache', () => {
  it('migrates once and retries failures without replacing legacy data', async () => {
    const legacy = vi.fn().mockReturnValue('legacy');
    const get = vi.fn().mockResolvedValue({ initialized: false, userPrompt: '', revision: 'uninitialized' });
    const migrate = vi.fn().mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce(wire('legacy'));
    const cache = createPersonalizationCache({ get, migrate, save: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, legacy);
    cache.setOwner(owner);
    await expect(cache.ready()).rejects.toThrow('failed');
    expect(cache.getSnapshot().status).toBe('unavailable');
    await cache.ready();
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'legacy' });
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it('does not publish an old account response after switching owner', async () => {
    let resolve!: (value: PersonalizationWire) => void;
    const get = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValueOnce(wire('new'));
    const cache = createPersonalizationCache({ get, migrate: vi.fn(), save: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => '');
    cache.setOwner(owner);
    const first = cache.refresh();
    await Promise.resolve();
    cache.setOwner({ dataOwnerId: 'b', ownerGeneration: 2 });
    await cache.ready();
    resolve(wire('old'));
    await first;
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'new' });
  });

  it('refreshes after saving even if an earlier read races the write', async () => {
    let finishSave!: (value: PersonalizationWire) => void;
    const get = vi.fn().mockResolvedValueOnce(wire('old')).mockResolvedValueOnce(wire('old')).mockResolvedValueOnce(wire('new'));
    const save = vi.fn().mockImplementation(() => new Promise(done => { finishSave = done; }));
    const cache = createPersonalizationCache({ get, save, migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => '');
    cache.setOwner(owner);
    await cache.ready();
    const saving = cache.save('new', 'old');
    await cache.refresh();
    finishSave(wire('new'));
    await saving;
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'new' });
  });

  it('waits for a different window\'s update before a new task can use the prompt', async () => {
    let finish!: (value: PersonalizationWire) => void;
    const get = vi.fn().mockResolvedValueOnce(wire('old'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const cache = createPersonalizationCache({ get, save: vi.fn(), migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => null);
    cache.setOwner(owner);
    await cache.ready();
    expect(cache.isReady()).toBe(true);
    const refreshing = cache.refresh();
    expect(cache.isReady()).toBe(false);
    let completed = false;
    const taskGate = cache.ready().then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish(wire('new'));
    await Promise.all([refreshing, taskGate]);
    expect(cache.isReady()).toBe(true);
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'new' });
  });

  it('does not fall back to an old prompt when an invalidation read fails', async () => {
    const get = vi.fn().mockResolvedValueOnce(wire('old')).mockRejectedValueOnce(new Error('offline'));
    const cache = createPersonalizationCache({ get, save: vi.fn(), migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => null);
    cache.setOwner(owner);
    await cache.ready();
    const refreshing = cache.refresh();
    const taskGate = cache.ready();
    await expect(refreshing).rejects.toThrow('offline');
    await expect(taskGate).rejects.toThrow('offline');
    expect(cache.isReady()).toBe(false);
    expect(cache.getSnapshot().status).toBe('unavailable');
  });

  it('coalesces invalidations and retries if the in-flight read fails', async () => {
    let failOlder!: (error: Error) => void;
    const get = vi.fn().mockResolvedValueOnce(wire('old'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failOlder = reject; }))
      .mockResolvedValueOnce(wire('new'));
    const cache = createPersonalizationCache({ get, save: vi.fn(), migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => null);
    cache.setOwner(owner);
    await cache.ready();
    const older = cache.refresh();
    const taskGate = cache.ready();
    await Promise.resolve();
    const newer = cache.refresh();
    const burst = cache.refresh();
    expect(get).toHaveBeenCalledTimes(2);
    failOlder(new Error('outdated read failed'));
    await Promise.all([older, newer, burst]);
    await expect(taskGate).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(3);
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'new' });
  });

  it('does not publish a stale read while coalescing repeated notifications', async () => {
    let finishFirst!: (value: PersonalizationWire) => void;
    let finishSecond!: (value: PersonalizationWire) => void;
    const get = vi.fn().mockResolvedValueOnce(wire('initial'))
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    const cache = createPersonalizationCache({ get, save: vi.fn(), migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => null);
    cache.setOwner(owner);
    await cache.ready();
    const pending = cache.refresh();
    await Promise.resolve();
    const more = [cache.refresh(), cache.refresh(), cache.refresh()];
    finishFirst(wire('stale'));
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(cache.getSnapshot()).toMatchObject({ value: 'initial' });
    expect(cache.isReady()).toBe(false);
    finishSecond(wire('latest'));
    await Promise.all([pending, ...more]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'latest' });
  });

  it('reports a committed save even if the subsequent read fails', async () => {
    const get = vi.fn().mockResolvedValueOnce(wire('old')).mockRejectedValueOnce(new Error('read failed'));
    const save = vi.fn().mockResolvedValue(wire('new'));
    const cache = createPersonalizationCache({ get, save, migrate: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => null);
    cache.setOwner(owner);
    await cache.ready();
    await expect(cache.save('new', 'old')).resolves.toBeUndefined();
    expect(cache.getSnapshot().status).toBe('unavailable');
  });

  it('waits for the newer read when migration triggers a change notification', async () => {
    let finishRead!: (value: PersonalizationWire) => void;
    let cache!: ReturnType<typeof createPersonalizationCache>;
    const get = vi.fn().mockResolvedValueOnce({ initialized: false, userPrompt: '', revision: 'initial' })
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const migrate = vi.fn().mockImplementation(async () => {
      void cache.refresh();
      return wire('legacy');
    });
    cache = createPersonalizationCache({ get, migrate, save: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge, () => 'legacy');
    cache.setOwner(owner);
    let finished = false;
    const ready = cache.ready().then(() => { finished = true; });
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    expect(finished).toBe(false);
    finishRead(wire('legacy'));
    await ready;
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'legacy' });
  });

  it('preserves and exposes a different old client value after a user edit', async () => {
    const acknowledge = vi.fn();
    const bridge = { get: vi.fn().mockResolvedValue(wire('edited')),
      migrate: vi.fn().mockResolvedValue(wire('edited')), save: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge;
    const cache = createPersonalizationCache(bridge, () => 'old desktop', () => false, acknowledge);
    cache.setOwner(owner);
    await cache.ready();
    expect(bridge.migrate).toHaveBeenCalledWith(owner, 'old desktop');
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: 'edited', legacyConflict: 'old desktop' });
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('exposes a later nonempty legacy value as a conflict with an imported empty prompt', async () => {
    const acknowledge = vi.fn();
    const bridge = { get: vi.fn().mockResolvedValue(wire('')),
      migrate: vi.fn().mockResolvedValue(wire('')), save: vi.fn(), onChanged: vi.fn() } as PersonalizationBridge;
    const cache = createPersonalizationCache(bridge, () => 'old desktop', () => false, acknowledge);
    cache.setOwner(owner);
    await cache.ready();
    expect(bridge.migrate).toHaveBeenCalledWith(owner, 'old desktop');
    expect(cache.getSnapshot()).toMatchObject({ status: 'ready', value: '', legacyConflict: 'old desktop' });
    expect(acknowledge).not.toHaveBeenCalled();
  });
});
