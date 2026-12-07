import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('electron', () => ({ webContents: { fromId: vi.fn() } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: () => ({ read: () => ({ activeMode: 'signed-out' }), writePatch: vi.fn() }),
}));

import { webContents } from 'electron';
import { beginAppSessionBoundary, commitActiveAppSession, commitVolatileAppSession } from '../../appSessionState.js';
import { getRsbBrowserBridge, _resetRsbBrowserBridgeForTests } from '../index.js';

// #16277: use the real pre-commit notification ordering, not a mock that fires
// after updating the owner. No account files or credentials are read/written.
function retainedGuest(id = 101) {
  const guest = Object.assign(new EventEmitter(), { id, isDestroyed: () => false });
  vi.mocked(webContents.fromId).mockReturnValue(guest as unknown as Electron.WebContents);
  const registry = getRsbBrowserBridge();
  registry.report({ sessionId: 'source-task', tabId: 'editor', webContentsId: id });
  registry.setRetained('source-task', 'editor', id, true);
  return registry;
}

beforeEach(() => {
  _resetRsbBrowserBridgeForTests();
  commitActiveAppSession('cloud', 'owner-a');
});
afterEach(() => { _resetRsbBrowserBridgeForTests(); });

describe('retention across committed account boundaries', () => {
  it.each([commitActiveAppSession, commitVolatileAppSession])('revokes on logout after the pre-commit notification', async (commit) => {
    const registry = retainedGuest();
    const invalidated = vi.fn();
    registry.onRetentionInvalidated(invalidated);
    commit('signed-out');
    await Promise.resolve();
    expect(registry.isRetained('editor')).toBe(false);
    expect(invalidated).toHaveBeenCalledWith({ sessionId: 'source-task', tabId: 'editor', webContentsId: 101 });
    expect(() => registry.setRetained('source-task', 'editor', 101, true)).toThrow('RETENTION_REVOKED');
  });

  it('blocks re-grant during a switch, then invalidates the old guest even after switching back', async () => {
    const registry = retainedGuest();
    commitActiveAppSession('cloud', 'owner-b');
    expect(() => registry.setRetained('source-task', 'editor', 101, true)).toThrow('RETENTION_REVOKED');
    commitActiveAppSession('cloud', 'owner-a');
    await Promise.resolve();
    expect(registry.isRetained('editor')).toBe(false);
    expect(() => registry.setRetained('source-task', 'editor', 101, true)).toThrow('RETENTION_REVOKED');
  });

  it('preserves the guest across a transient boundary and same-owner generation repair', async () => {
    const registry = retainedGuest();
    const release = beginAppSessionBoundary();
    expect(() => registry.setRetained('source-task', 'editor', 101, true)).toThrow('RETENTION_REVOKED');
    release();
    commitActiveAppSession('cloud', 'owner-a', true);
    await Promise.resolve();
    expect(registry.isRetained('editor')).toBe(true);
    expect(registry.setRetained('source-task', 'editor', 101, false)).toBe(false);
  });

  it('does not apply queued old-registry invalidation to a replacement singleton', async () => {
    retainedGuest();
    commitActiveAppSession('cloud', 'owner-b');
    _resetRsbBrowserBridgeForTests();
    const replacement = retainedGuest(202);
    await Promise.resolve();
    expect(replacement.isRetained('editor')).toBe(true);
  });
});
