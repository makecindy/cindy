import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';

function callback(source: string, start: string, end: string, names: string[], values: unknown[]) {
  source = source.replace(/\r\n/g, '\n');
  const from = source.indexOf(start);
  if (from < 0) throw new Error('callback start missing');
  const to = source.indexOf(end, from);
  if (to < 0) throw new Error('callback end missing');
  const body = source.slice(from + start.length, to);
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...names, js)(...values);
}
const desktop = readFileSync(fileURLToPath(new URL('../../../renderer/lib/makerChatStore.ts', import.meta.url)), 'utf8');
const mobile = readFileSync(fileURLToPath(new URL('../../../../../mobile/app/sessions/[sessionId].tsx', import.meta.url)), 'utf8');
describe.each(['\n', '\r\n'])('automatic scan budget fallback owners (%j)', (newline) => {
  const desktopSource = desktop.replace(/\r?\n/g, newline);
  const mobileSource = mobile.replace(/\r?\n/g, newline);
  it.each([true, false])('Desktop refills only the current active view (active=%s)', async (active) => {
    const reconcile = vi.fn(async () => true);
    const view = { isActive: () => active, getSnapshot: () => ({ ready: false, error: new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded') }) };
    for (const current of [true, false]) {
      reconcile.mockClear();
      const localPages = { deactivate: vi.fn() };
      const clearPersistTimer = vi.fn();
      callback(desktopSource, 'view.subscribe(() => {', '\n  });',
        ['isCurrent', 'sessions', 'sessionId', 'view', 'localPages', 'clearPersistTimer', 'isHistoryViewUnavailable', 'reconcileRemoteMessages', 'persistTimer', 'writeCache', 'setState', 'mirrorScheduled', 'mirrorSnapshot', '_messagesEpoch', 'mirrorEpoch', 'mirrorLease', '_activeViewSessions'],
        [() => current, new Set(['s']), 's', view, localPages, clearPersistTimer, isHistoryViewUnavailable, reconcile, undefined, undefined, vi.fn(), false, vi.fn(), new Map(), 0, 0, new Map()]);
      await Promise.resolve();
      expect(clearPersistTimer).toHaveBeenCalledTimes(1);
      expect(localPages.deactivate).toHaveBeenCalledTimes(active ? 0 : 1);
      expect(reconcile).toHaveBeenCalledTimes(active && current ? 1 : 0);
      if (active && current) expect(reconcile).toHaveBeenCalledWith('s', { force: true });
    }
  });
  it.each([true, false])('Mobile refills only an active unavailable view (active=%s)', (active) => {
    for (const error of [null, new Error('[CHANNEL_NOT_ALLOWED] Old Host'), new Error('[INTERNAL] transient'), new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded')]) {
      const requestSync = vi.fn();
      callback(mobileSource, '    remoteSyncContextKey,\n  );\n  useEffect(() => {', '\n  }, [historyView.snapshot.error, historyView.view, requestSync]);',
        ['historyView', 'isHistoryViewUnavailable', 'requestSync'],
        [{ view: { isActive: () => active }, snapshot: { error } }, isHistoryViewUnavailable, requestSync]);
      expect(requestSync).toHaveBeenCalledTimes(active && /UNSUPPORTED_CAPABILITY/.test(String(error)) ? 1 : 0);
      if (active && /UNSUPPORTED_CAPABILITY/.test(String(error))) expect(requestSync).toHaveBeenCalledWith({ reason: 'manual', replaceMessages: true });
    }
  });
});
