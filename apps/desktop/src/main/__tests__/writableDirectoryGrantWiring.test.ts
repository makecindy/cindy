import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const desktopRoot = resolve(__dirname, '../..');
const read = (relative: string): string =>
  readFileSync(resolve(desktopRoot, relative), 'utf8').replace(/\r\n?/g, '\n');

describe('writable directory grant wiring', () => {
  it('issues picker evidence in Main and binds active task additions to the IPC sender', () => {
    const bootstrap = read('main/bootstrap-electron.ts');
    const register = read('main/maker-ipc/register.ts');
    const dialogStart = bootstrap.indexOf("'dialog:show-open-directory'");
    const dialogEnd = bootstrap.indexOf("'dialog:show-open-file'", dialogStart);
    const dialog = bootstrap.slice(dialogStart, dialogEnd);
    expect(dialog).toContain('assertTrustedAppRendererEvent(event)');
    expect(dialog).toContain('issueWritableDirectoryPickerGrant({');
    expect(dialog).toContain('senderId: event.sender.id');
    const recentStart = bootstrap.indexOf("'dialog:authorize-recent-writable-directory'");
    const recent = bootstrap.slice(recentStart, bootstrap.indexOf('ipcMain.handle(', recentStart));
    expect(recent).toContain('assertTrustedAppRendererEvent(event)');
    expect(recent).toContain('isRecentProject: (candidate) => hasRecentWorkdir(candidate)');
    expect(recent).toContain('senderId: event.sender.id');
    expect(recent).toContain("client: {");
    expect(recent).toContain('/api/recent-workdirs/list');
    expect(register).toContain('consumeWritableDirectoryPickerGrants({');
    expect(register).toContain('scopeId: sessionId');
    expect(register).toContain('senderId: options.senderId');
  });

  it('routes a share import pick to its own original-window picker before any writable grant handling', () => {
    const bootstrap = read('main/bootstrap-electron.ts');
    const dialogStart = bootstrap.indexOf("'dialog:show-open-directory'");
    const dialog = bootstrap.slice(dialogStart, bootstrap.indexOf("'dialog:show-open-file'", dialogStart));
    const share = dialog.indexOf('if (sessionShareDraftId !== undefined) {');
    const shareBranch = dialog.slice(share, dialog.indexOf('const projectOwner = projectWindowOwnerStamp();', share));
    expect(share).toBeGreaterThan(0);
    expect(shareBranch).toContain('assertTrustedAppRendererEvent(event)');
    expect(shareBranch).toContain("throwIpcError('INVALID_PARAMS'");
    expect(shareBranch).toContain('return pickSessionShareDirectory(event,');
    expect(dialog.indexOf('writableGrantScope !== undefined')).toBeGreaterThan(share);
    expect(dialog.indexOf('issueWritableDirectoryPickerGrant({')).toBeGreaterThan(share);
    expect(dialog).not.toContain('SessionShareDirectory(event, targetWin');
    const wizard = read('renderer/components/settings/SessionShareImportWizard.tsx');
    expect(wizard).toContain('{ sessionShareDraftId: draftId }');
    expect(wizard).not.toContain('writableGrantScope');
  });

  it('creates a Host task through the window that made the request, with its worktree progress', () => {
    const bootstrap = read('main/bootstrap-electron.ts');
    const start = bootstrap.indexOf('createWindowTask: async (event, body) => {');
    const create = bootstrap.slice(start, bootstrap.indexOf('assertTrusted: assertTrustedAppRendererEvent', start));
    expect(start).toBeGreaterThan(0);
    expect(create).toContain("findHostIpcEntry('local-db:sessions:create:v2')");
    expect(create).toContain('capturePickerDocument?.(event.sender, event)');
    expect(create).toContain('invokeWithWorktreeProgress(event, entry, [body], document)');
  });

  it('uses the reserved local draft task id for picker scope and persisted session creation', () => {
    const draft = read('renderer/features/cc-agent/NewMakerDraftRoute.tsx');
    expect(draft).toContain('const localDraftSessionIdRef = useRef(provisionalDraftTaskIdForCurrentOwner() ?? makeDraftSessionId())');
    expect(draft).toContain('writableGrantScope={localDraftSessionIdRef.current}');
    const localCreateIds = [...draft.matchAll(/const sessionId = (?:sharedSessionId \?\? )?prepareProvisionalDraftForSend\(([^;]+)\);/g)];
    expect(localCreateIds).toHaveLength(2);
    expect(localCreateIds.map(([call]) => call.startsWith('const sessionId = sharedSessionId ?? '))).toEqual([false, true]);
    for (const [, args] of localCreateIds) {
      expect(args).toContain('id: localDraftSessionIdRef.current,');
      expect(args).toContain('writableDirs: effectiveWritableDirs,');
    }
    expect(draft).toContain('goalSessionId = localDraftSessionIdRef.current');
  });

  it('blocks raw local DB updates and consumes picker evidence before local create', () => {
    const sessions = read('main/localDb/ipc/sessions.ts');
    const createStart = sessions.indexOf("ipcMain.handle('local-db:sessions:create'");
    const updateStart = sessions.indexOf("ipcMain.handle('local-db:sessions:update'");
    const create = sessions.slice(createStart, updateStart);
    expect(create).toContain('assertTrustedAppRendererEvent(event)');
    expect(create).toContain('return createUserSession(body, {');
    expect(create).toContain('senderId: event.sender.id');
    const service = read('main/localDb/ipc/createUserSession.ts');
    expect(service).toContain('senderId: ports.senderId');
    expect(service).toContain('consumeWritableDirectoryPickerGrants({');
    expect(service.indexOf('consumeWritableDirectoryPickerGrants({')).toBeLessThan(
      service.indexOf('db.insert(sessions)'),
    );
    const update = sessions.slice(updateStart, sessions.indexOf("'local-db:sessions:patch-meta'"));
    expect(update).toContain('return updateSessionInDb(sid, p, opts)');
    const updateBody = sessions.slice(
      sessions.indexOf('export async function updateSessionInDb('),
      sessions.indexOf('export async function patchSessionMetaInDb('),
    );
    expect(updateBody).toContain('p.extraDirs !== undefined || p.writableDirs !== undefined');
  });
});
