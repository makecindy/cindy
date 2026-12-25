import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('completed unread handoff wiring', () => {
  it('hands off on a normal quit before the scheduler, account and badge are torn down', () => {
    const source = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
    const at = (name: string) => source.indexOf(`'${name}'`);
    const handoff = source.indexOf("onQuit('completed-unread-handoff', handOffCompletedUnread, 'sync')");
    expect(handoff).toBeGreaterThan(0);
    for (const later of ['plugin-market-periodic-sync', 'session-active-turn-freeze', 'auth-manager', 'app-badge-clear']) {
      expect(at(later)).toBeGreaterThan(handoff);
    }
  });

  it('adds restored rows only to the complete active-session list', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8');
    const handler = source.slice(source.indexOf('ipcMain.handle(MAKER_INVOKE.LIST_ACTIVE'));
    const complete = handler.indexOf('snapshotVersion === 2');
    const restored = handler.indexOf('listRestoredActiveSessions()');
    const legacy = handler.indexOf('return sessionsList;');
    expect(complete).toBeGreaterThan(0);
    expect(restored).toBeGreaterThan(complete);
    expect(restored).toBeLessThan(handler.indexOf("format: 'active-sessions-v2'"));
    expect(legacy).toBeGreaterThan(restored);
    expect(handler.indexOf('listRestoredActiveSessions()', restored + 1)).toBe(-1);
  });
});
