import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = resolve(__dirname, '..');

function read(relPath: string): string {
  return readFileSync(resolve(RENDERER_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

const railNav = read('features/cc-agent/sidebar/RailNav.tsx');
const linkChip = read('components/chat/SessionLinkChip.tsx');
const waitBanner = read('components/chat/CredentialSwitchWaitBanner.tsx');
const notifications = read('features/cc-agent/SessionNotificationProvider.tsx');
const draftRoute = read('features/cc-agent/NewMakerDraftRoute.tsx');

describe('desktop 会话标题投影出口', () => {
  it('rail 置顶瓷砖、aria-label 与悬浮预览卡都用显示标题', () => {
    expect(railNav).toContain(
      "const displayTitle = getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t);",
    );
    expect(railNav).toContain('aria-label={displayTitle}');
    expect(railNav).toContain('{pinnedTileLabel(displayTitle)}');
    expect(railNav).not.toContain('pinnedTileLabel(session.title)');
    expect(railNav).not.toContain('aria-label={session.title}');
  });

  it('聊天里的会话 chip 过投影', () => {
    expect(linkChip).toContain("projectDraftSessionTitle(resolvedTitle, t('ccAgent.common.unnamedSession'))");
  });

  it('凭证等待横幅在渲染时投影,state 里仍存原始标题', () => {
    expect(waitBanner).toContain(
      "projectDraftSessionTitle(title, t('ccAgent.common.unnamedSession'))",
    );
    expect(waitBanner).toContain('setBlockerTitles(titles.filter(');
    expect(waitBanner).toContain('.then((session) => session.title?.trim() || null)');
  });

  it('新建会话的两条交接失败路径都撤回标题预览', () => {
    expect(draftRoute).toContain('emitAutoTitlePreviewCleared(newSession.id);');
    const restoreFn = draftRoute.indexOf('const restoreFirstMessageDraft = () => {');
    const clearInRestore = draftRoute.indexOf('emitAutoTitlePreviewCleared(newSession.id);', restoreFn);
    const restoreFnEnd = draftRoute.indexOf('};', restoreFn);
    expect(restoreFn).toBeGreaterThan(-1);
    expect(clearInRestore).toBeGreaterThan(restoreFn);
    expect(clearInRestore).toBeLessThan(restoreFnEnd);

    expect(draftRoute).toContain('if (optimisticGoalTitle) emitAutoTitlePreviewCleared(newSession.id);');

    expect(draftRoute).toContain('let optimisticTitleSessionId: string | null = null;');
    expect(draftRoute).toContain(
      'if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);',
    );
    expect(draftRoute).toContain('let remoteOptimisticTitleSessionId: string | null = null;');
    expect(draftRoute).toContain(
      'remoteProjectsStore.clearPendingTitlePreview(remoteOptimisticTitleSessionId);',
    );
    const remotePreviewClear = draftRoute.indexOf(
      'remoteProjectsStore.clearPendingTitlePreview(remoteOptimisticTitleSessionId);',
    );
    const ownerChangedReturn = draftRoute.indexOf(
      'if (isRemotePrecreatedWorktreeOwnerChangedError(err)) return;',
      remotePreviewClear,
    );
    expect(remotePreviewClear).toBeGreaterThan(-1);
    expect(ownerChangedReturn).toBeGreaterThan(remotePreviewClear);
    expect(draftRoute).toContain(
      'if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);\n              toastCreateSessionFailed();',
    );
    expect(draftRoute).toContain(
      'if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);\n            toastCreateSessionFailed();',
    );
    expect(draftRoute).toContain(
      'if (optimisticGoalTitle) emitAutoTitlePreviewCleared(goalSessionId);',
    );
    const goalAutoName = draftRoute.indexOf(
      'makerChatStore.autoNameSession(newSession.id, objective, capabilityAgentKind);',
    );
    expect(goalAutoName).toBeGreaterThan(-1);
    const goalCatch = draftRoute.indexOf('} catch (error) {', goalAutoName);
    const goalCatchCleanup = draftRoute.indexOf(
      'if (isLocalGoalWorktreeCleanupPendingError(error))',
      goalCatch,
    );
    expect(goalCatch).toBeGreaterThan(goalAutoName);
    expect(goalCatchCleanup).toBeGreaterThan(goalCatch);
    const goalClearInCatch = draftRoute.indexOf(
      'if (goalSessionId && optimisticGoalTitle) emitAutoTitlePreviewCleared(goalSessionId);',
      goalCatch,
    );
    expect(goalClearInCatch).toBeGreaterThan(goalCatch);
    expect(goalClearInCatch).toBeLessThan(goalCatchCleanup);
    const previewBeforeCreate = draftRoute.indexOf('emitAutoTitlePreview(sessionId, optimisticTitle)');
    const sendCreate = draftRoute.indexOf('const newSession = await createSession({', previewBeforeCreate);
    expect(previewBeforeCreate).toBeGreaterThan(-1);
    expect(sendCreate).toBeGreaterThan(previewBeforeCreate);
    expect(read('features/cc-agent/remoteSessionHandoff.ts')).toContain('Boolean(normalizeAutoTitle(message.content))');
  });

  it('系统通知 / 飞书 / 手机推送的标题过投影,且语言走 ref 不被钉在首次渲染', () => {
    expect(notifications).toContain(
      'const title = projectDraftSessionTitle(session.title, unnamedLabelRef.current);',
    );
    expect(notifications).toContain('if (await isReviewSessionNotificationTarget(sessionId)) return;');
    expect(notifications).toContain('const botTitle = await botOwnedSessionNotificationTitle(sessionId);');
    expect(notifications).toContain('if (botTitle === BOT_GROUP_LANE_SESSION) return;');
    expect(notifications).toContain(
      'sendSessionEventNotification(sessionId, botTitle ?? unnamedLabelRef.current, kind, options);',
    );
    expect(notifications).toContain("unnamedLabelRef.current = t('ccAgent.common.unnamedSession');");
  });
});
