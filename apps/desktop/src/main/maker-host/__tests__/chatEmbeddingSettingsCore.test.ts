import { describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../shared/ipc-errors.js';
import { createChatEmbeddingControl, type ChatEmbeddingControlPorts } from '../chatEmbeddingSettingsCore.js';

const owner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const context = { mode: 'cloud' as const, isAuthenticated: true, userId: 'owner-a', membershipKind: 'org' as const };

type Store = ChatEmbeddingControlPorts['store'];

function harness(overrides: Partial<ChatEmbeddingControlPorts> = {}, failing: Partial<Store> = {}) {
  const calls: string[] = [];
  let enabled: boolean | null = null;
  const store: Store = {
    readChatEmbeddingSettingsState: () => ({
      value: { enabled: enabled ?? true }, defaults: { enabled: true },
      isCustomized: enabled !== null, customizedKeys: enabled !== null ? ['enabled'] : [],
    }),
    writeChatEmbeddingEnabled: async (next) => { calls.push(`write:${next}`); enabled = next; return store.readChatEmbeddingSettingsState(context); },
    resetChatEmbeddingSettings: async () => { calls.push('reset'); enabled = null; return store.readChatEmbeddingSettingsState(context); },
  };
  const logPersistError = vi.fn();
  const ports: ChatEmbeddingControlPorts = {
    store: { ...store, ...failing }, context: () => context, available: () => true, owner: () => owner, boundaryPending: () => false,
    reconcile: async () => { calls.push('reconcile'); }, logPersistError, ...overrides,
  };
  return { control: createChatEmbeddingControl(ports), calls, logPersistError };
}

describe('chat embedding control shared by Desktop and the Host', () => {
  it('writes, reconciles once, and answers with the projection that hides an unavailable runtime', async () => {
    const h = harness();
    await expect(h.control.set(false, owner)).resolves.toEqual({ enabled: false, isCustomized: true, defaultEnabled: true });
    await expect(h.control.reset(owner)).resolves.toEqual({ enabled: true, isCustomized: false, defaultEnabled: true });
    expect(h.calls).toEqual(['write:false', 'reconcile', 'reset', 'reconcile']);
    const unavailable = harness({ available: () => false });
    expect(unavailable.control.get()).toEqual({ enabled: false, isCustomized: false, defaultEnabled: false });
  });

  it('refuses a bad value, a stale or missing owner stamp, and enabling without a runtime before any write', async () => {
    const h = harness();
    await expect(Promise.resolve().then(() => h.control.set('yes', owner))).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(Promise.resolve().then(() => h.control.set(false, { ...owner, ownerGeneration: 2 }))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(Promise.resolve().then(() => h.control.reset(undefined))).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    const pending = harness({ boundaryPending: () => true });
    await expect(Promise.resolve().then(() => pending.control.reset(owner))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const unavailable = harness({ available: () => false });
    await expect(Promise.resolve().then(() => unavailable.control.set(true, owner))).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(unavailable.control.set(false, owner)).resolves.toMatchObject({ enabled: false, isCustomized: true });
    expect([...h.calls, ...pending.calls]).toEqual([]);
    expect(unavailable.calls).toEqual(['write:false', 'reconcile']);
  });

  it('reconciles after a failed write and logs only failures that are not already IPC errors', async () => {
    const broken = harness({}, { writeChatEmbeddingEnabled: async () => { throw new Error('EACCES'); } });
    await expect(broken.control.set(false, owner)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(broken.calls).toEqual(['reconcile']);
    expect(broken.logPersistError).toHaveBeenCalledWith('Failed to save chat embedding settings', expect.any(Error));
    const refused = harness({}, { resetChatEmbeddingSettings: async () => { throw createIpcError('PRECONDITION_FAILED', 'held'); } });
    await expect(refused.control.reset(owner)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(refused.calls).toEqual(['reconcile']);
    expect(refused.logPersistError).not.toHaveBeenCalled();
  });
});
