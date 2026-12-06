import { expect, it } from 'vitest';
import type { IpcMain } from 'electron';
import { dataOwnerStorageKey } from '../dataOwnerPath';
import { registerWorkerPrefsOwnerScopeIpc } from '../workerPrefsOwnerScopeIpc';

// Unit: use the real main-process registration and the same owner-key derivation
// as owner-scoped files. The renderer never receives the raw id back.
it('returns the owner directory scope through the bounded Worker preference IPC', () => {
  let listener: ((event: { returnValue: unknown }, ownerId: unknown) => void) | undefined;
  const on = (channel: string, callback: (event: { returnValue: unknown }, ownerId: unknown) => void) => {
    expect(channel).toBe('worker-prefs:owner-scope-key');
    listener = callback;
    return undefined as never;
  };
  let trusted = true;
  registerWorkerPrefsOwnerScopeIpc({ on: on as unknown as IpcMain['on'] }, () => trusted);
  const event = { returnValue: undefined as unknown };
  listener!(event, 'owner-A');
  expect(event.returnValue).toBe(dataOwnerStorageKey('owner-A'));
  trusted = false;
  listener!(event, 'owner-A');
  expect(event.returnValue).toBeNull();
  trusted = true;
  listener!(event, '');
  expect(event.returnValue).toBeNull();
  listener!(event, 'x'.repeat(257));
  expect(event.returnValue).toBeNull();
});
