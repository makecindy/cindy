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
    // 最近列表是第二个发放入口：同样只给可信窗口，且只认最近项目里的路径。
    const recentStart = bootstrap.indexOf("'dialog:authorize-recent-writable-directory'");
    const recent = bootstrap.slice(recentStart, bootstrap.indexOf('ipcMain.handle(', recentStart));
    expect(recent).toContain('assertTrustedAppRendererEvent(event)');
    expect(recent).toContain('isRecentProject: (candidate) => hasRecentWorkdir(candidate)');
    expect(recent).toContain('senderId: event.sender.id');
    expect(register).toContain('consumeWritableDirectoryPickerGrants({');
    expect(register).toContain('scopeId: sessionId');
    expect(register).toContain('senderId: options.senderId');
  });

  it('uses the reserved local draft task id for picker scope and persisted session creation', () => {
    const draft = read('renderer/features/cc-agent/NewMakerDraftRoute.tsx');
    // An unsent task already opened from this draft keeps its id when the user comes back.
    expect(draft).toContain('const localDraftSessionIdRef = useRef(provisionalDraftTaskIdForCurrentOwner() ?? makeDraftSessionId())');
    expect(draft).toContain('writableGrantScope={localDraftSessionIdRef.current}');
    const localCreateIds = [...draft.matchAll(/const sessionId = prepareProvisionalDraftForSend\(([^;]+)\);/g)];
    expect(localCreateIds).toHaveLength(2);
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
    // update handler 只做 adapter,业务体在 updateSessionInDb(MCP 会话操作工具共用同一路径)。
    const update = sessions.slice(updateStart, sessions.indexOf("'local-db:sessions:patch-meta'"));
    expect(update).toContain('return updateSessionInDb(sid, p, opts)');
    const updateBody = sessions.slice(
      sessions.indexOf('export async function updateSessionInDb('),
      sessions.indexOf('export async function patchSessionMetaInDb('),
    );
    expect(updateBody).toContain('p.extraDirs !== undefined || p.writableDirs !== undefined');
  });
});
