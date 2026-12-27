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

  it('clears a restored question on every input from the user and never throws or blocks it', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8');
    const helperStart = source.indexOf('function noteRestoredQuestionUserInput(sessionId: string): void {');
    const helper = source.slice(helperStart, source.indexOf('\n}\n', helperStart));
    expect(helperStart).toBeGreaterThan(0);
    expect(helper.split('\n')[1]).toBe("  try { getAgentIslandService()?.noteUserInput(sessionId); } catch (error) { log.warn('restored question reminder update failed', { error: String(error) }); }");
    const start = source.indexOf('function noteStartupUserInput(sessionId: string, text: string, clientId?: unknown): void {');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(body.split('\n')[1]).toBe('  noteRestoredQuestionUserInput(sessionId);');
    expect(body).toContain('const runner = activeStartupAutoResumeRunner;');
    expect(source).toContain('noteAsyncQuestionReplyClientId, noteUserAnswer: noteRestoredQuestionUserInput,');
    expect(source).toContain('if (!channelGuestInput && !toolsDisabled) noteRestoredQuestionUserInput(targetSessionId);');
    expect(source.match(/noteRestoredQuestionUserInput\(/g)).toHaveLength(3);
  });

  it('clears on the owner\'s IM messages only, and rechecks after an async card settles', () => {
    const runner = readFileSync(new URL('../../im/shared/turnRunner.ts', import.meta.url), 'utf8');
    const first = runner.indexOf('afterTurnReserved: async () => {');
    const retry = runner.indexOf('afterTurnReserved: async () => {', first + 1);
    const owner = runner.indexOf('if (resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope)) {', first);
    expect(owner).toBeGreaterThan(first);
    expect(owner).toBeLessThan(retry);
    expect(runner.indexOf('getAgentIslandService()?.noteUserInput(rowId)')).toBeGreaterThan(owner);
    expect(runner.match(/noteUserInput\(/g)).toHaveLength(1);
    const broadcaster = readFileSync(new URL('../../messagePersistBroadcaster.ts', import.meta.url), 'utf8');
    expect(broadcaster).toContain("if (updated && request.delivery === 'async') getAgentIslandService()?.noteAskUserQuestionSettled(sessionId);");
  });
});
