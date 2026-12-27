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

  it('only reads the reply id on the ordinary send path and never throws or blocks it', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8');
    const start = source.indexOf('function noteStartupUserInput(sessionId: string, text: string, clientId?: unknown): void {');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(start).toBeGreaterThan(0);
    expect(body.split('\n')[1]).toBe("  try { getAgentIslandService()?.noteAskUserFollowUp(sessionId, clientId); } catch (error) { log.warn('restored question reminder update failed', { error: String(error) }); }");
    expect(body.match(/noteAskUserFollowUp/g)).toHaveLength(1);
    expect(body).toContain('const runner = activeStartupAutoResumeRunner;');
  });
});
