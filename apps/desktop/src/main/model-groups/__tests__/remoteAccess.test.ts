import { describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

import { sanitizeModelGroupRouteNote, type ModelGroupRouteNote } from '../../../shared/modelGroups.js';
import { assertModelGroupsCaller } from '../remoteAccess.js';
import { acceptModelGroupRouteNote, type ModelGroupRouteNotePorts } from '../routeNote.js';

const event = {} as IpcMainInvokeEvent;

describe('assertModelGroupsCaller', () => {
  it.each([
    { name: 'local trusted renderer', isDeviceLink: false, origin: undefined, trusted: true, ok: true },
    { name: 'local untrusted page', isDeviceLink: false, origin: undefined, trusted: false, ok: false },
    { name: 'same-account owner controller', isDeviceLink: true, origin: 'owner' as const, trusted: false, ok: true },
    { name: 'shared task / scoped controller', isDeviceLink: true, origin: 'scoped' as const, trusted: true, ok: false },
    { name: 'device link without origin', isDeviceLink: true, origin: undefined, trusted: true, ok: false },
  ])('$name', ({ isDeviceLink, origin, trusted, ok }) => {
    const assertTrusted = vi.fn(() => { if (!trusted) throw new Error('untrusted'); });
    const call = () => assertModelGroupsCaller(event, { isDeviceLink: () => isDeviceLink, origin: () => origin, assertTrusted });
    if (ok) expect(call).not.toThrow();
    else expect(call).toThrow();
    expect(assertTrusted).toHaveBeenCalledTimes(isDeviceLink ? 0 : 1);
  });
});

const note: ModelGroupRouteNote = { pluginName: 'Daily', outcome: 'routed', modelName: 'GPT · Work', reason: 'Expiring soonest', source: 'model-group' };

function ports(overrides: Partial<ModelGroupRouteNotePorts> = {}) {
  const created: Array<{ sessionId: string; clientId: string; createdAt?: number; note: ModelGroupRouteNote }> = [];
  let polls = 0;
  const value: ModelGroupRouteNotePorts = {
    sessionExists: async () => true,
    firstUserMessageAt: async () => (++polls >= 3 ? 1_000 : null),
    createNote: async (sessionId, row) => { created.push({ sessionId, ...row }); },
    sleep: async () => undefined,
    ...overrides,
  };
  return { value, created };
}

describe('acceptModelGroupRouteNote', () => {
  it('writes one note right after the first user message once it lands', async () => {
    const { value, created } = ports();
    await expect(acceptModelGroupRouteNote(value, 's1', note, () => true)).resolves.toBe(true);
    await vi.waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toEqual({ sessionId: 's1', clientId: 'model-group-route:s1', createdAt: 1_001, note });
  });

  it('rejects a session that does not exist on this computer and writes nothing', async () => {
    const { value, created } = ports({ sessionExists: async () => false });
    await expect(acceptModelGroupRouteNote(value, 'missing', note, () => true)).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(created).toHaveLength(0);
  });

  it('still writes the note when the first message never shows up', async () => {
    const { value, created } = ports({ firstUserMessageAt: async () => null });
    await acceptModelGroupRouteNote(value, 's2', note, () => true);
    await vi.waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]?.createdAt).toBeUndefined();
  });

  it('drops a delayed note if the account changes while reading the first message', async () => {
    let current = true;
    const { value, created } = ports({
      firstUserMessageAt: async () => { current = false; return 1_000; },
    });
    await acceptModelGroupRouteNote(value, 's1', note, () => current);
    await Promise.resolve();
    expect(current).toBe(false);
    expect(created).toEqual([]);
  });
});

describe('sanitizeModelGroupRouteNote', () => {
  it.each([
    { name: 'missing group name', raw: { outcome: 'routed', modelName: 'm' }, expected: null },
    { name: 'unknown outcome', raw: { pluginName: 'g', outcome: 'other', modelName: 'm' }, expected: null },
    {
      name: 'kept note forces the only kept reason and drops foreign fields',
      raw: { pluginName: 'g', outcome: 'kept', modelName: 'm', why: 'failed', extra: 'x', source: 'plugin' },
      expected: { pluginName: 'g', outcome: 'kept', modelName: 'm', why: 'unavailable-route', source: 'model-group' },
    },
  ])('$name', ({ raw, expected }) => {
    expect(sanitizeModelGroupRouteNote(raw)).toEqual(expected);
  });

  it('bounds text fields from the remote side', () => {
    const result = sanitizeModelGroupRouteNote({ pluginName: 'g'.repeat(100), outcome: 'routed', modelName: 'm', reason: 'r'.repeat(2_000) });
    expect(result?.pluginName).toHaveLength(40);
    expect(result?.reason).toHaveLength(512);
  });
});
