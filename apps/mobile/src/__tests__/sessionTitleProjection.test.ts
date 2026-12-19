import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const APP_ROOT = resolve(__dirname, '..', '..');

function read(relPath: string): string {
  return readFileSync(resolve(APP_ROOT, relPath), 'utf8');
}

const sessionScreen = read('app/sessions/[sessionId].tsx');
const sessionListActions = read('src/session/useSessionListActions.ts');
const menuSheet = read('src/session/SessionMenuSheet.tsx');

describe('mobile 会话标题投影出口', () => {
  it('会话页标题栏过投影', () => {
    expect(sessionScreen).toContain(
      "projectDraftSessionTitle(currentSession?.title, t('session.menu.unnamedTitle'))",
    );
  });

  it('首页删除确认里的标题过投影', () => {
    expect(sessionListActions).toContain(
      "projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')).trim()",
    );
  });

  it('两个重命名入口都用投影值预填', () => {
    expect(sessionListActions).toContain(
      "setRenameSessionDraft(projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')))",
    );
    expect(menuSheet).toContain(
      "const renamePrefill = projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle'));",
    );
    expect(menuSheet).not.toContain("setTitleDraft(session.title ?? '')");
  });

  it('两个重命名入口的「没改就不落库」判据都覆盖投影值', () => {
    const submit = sessionListActions.slice(sessionListActions.indexOf('const confirmRenameSession = useCallback'));
    const saveAt = submit.indexOf('patchSession(');
    expect(saveAt).toBeGreaterThan(0);
    expect(submit.slice(0, saveAt).replace(/\r\n/g, '\n')).toContain([
      "if (title === (target.title ?? '') || title === projectDraftSessionTitle(target.title, t('session.menu.unnamedTitle'))) {",
      '      closeRenameSession();',
      '      return;',
      '    }',
    ].join('\n'));
    expect(menuSheet).toContain('if (!next || next === session.title || next === renamePrefill) {');
  });
});
