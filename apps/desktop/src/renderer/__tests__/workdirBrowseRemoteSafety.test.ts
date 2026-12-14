import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildDocModeSwitchProjects,
  projectFilesRoute,
  hasSwitchableDocModeProject,
  resolveDocModeFilesSession,
  shouldIgnoreDocModeProjectSwitch,
} from '@/features/cc-agent/workdir-browse/lib/docModeSwitchProjects';
import type { Session } from '@/lib/ccAgent.types';

const routeSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseRoute.tsx'),
  'utf8',
);

const sidebarBrowseSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseSidebar.tsx'),
  'utf8',
);

const dirtyConfirmSource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'cc-agent',
    'workdir-browse',
    'hooks',
    'useConfirmSwitchAwayIfDirty.ts',
  ),
  'utf8',
);

const fileContentSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'hooks', 'useFileContent.ts'),
  'utf8',
);

const fileBodySource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'FileBodyView.tsx'),
  'utf8',
);

const markdownImageHostSource = readFileSync(
  resolve(__dirname, '..', 'components', 'markdown', 'MarkdownImageLightboxHost.tsx'),
  'utf8',
);

const imagePreviewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'ImagePreview.tsx'),
  'utf8',
);

const generatedFilesCardSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'GeneratedFilesCard.tsx'),
  'utf8',
);

const composerAttachmentsSource = readFileSync(
  resolve(__dirname, '..', 'components', 'new-chat', 'ComposerAttachments.tsx'),
  'utf8',
);

const userMessageSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'UserMessage.tsx'),
  'utf8',
);

const rightSidebarShellSource = readFileSync(
  resolve(__dirname, '..', 'features', 'right-sidebar', 'RightSidebarShell.tsx'),
  'utf8',
);

const sidebarUpperSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
  'utf8',
);

const messageStreamSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'MessageStream.tsx'),
  'utf8',
);

const retainedTabHostsSource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'right-sidebar',
    'hooks',
    'useRetainedBrowserTabHosts.ts',
  ),
  'utf8',
);

const annotationGuardSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'messageStreamAnnotationGuard.ts'),
  'utf8',
);

const embeddedNavigationSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'embeddedSessionNavigation.tsx'),
  'utf8',
);

const sessionLinkSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'SessionLinkChip.tsx'),
  'utf8',
);

const handoffCardSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'SessionHandoffCard.tsx'),
  'utf8',
);

const automationBadgeSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'AutomationOriginBadge.tsx'),
  'utf8',
);

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
);

const featureLayoutSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentFeatureLayout.tsx'),
  'utf8',
);

const workerPanelSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'OrcaWorkerPanel.tsx'),
  'utf8',
);

const workerAnnotationGuardSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'lib', 'orcaWorkerAnnotationGuard.ts'),
  'utf8',
);

const workGroupBlockSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'WorkGroupBlock.tsx'),
  'utf8',
);

const imageLightboxSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'ImageLightbox.tsx'),
  'utf8',
);

const activeFileBodyHandleSource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'cc-agent',
    'workdir-browse',
    'lib',
    'activeFileBodyHandle.ts',
  ),
  'utf8',
);

const mainLayoutSource = readFileSync(
  resolve(__dirname, '..', 'components', 'layout', 'MainLayout.tsx'),
  'utf8',
);

const sessionSlashDispatchSource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'cc-agent',
    '__tests__',
    'sessionSlashDispatch.guard.test.ts',
  ),
  'utf8',
);

const sessionBaselineRecoverySource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'cc-agent',
    '__tests__',
    'sessionBaselineRecovery.test.ts',
  ),
  'utf8',
);

let sessionSeq = 0;
function session(partial: Partial<Session>): Session {
  sessionSeq += 1;
  const updatedAt = partial.updatedAt ?? `2026-06-15T00:00:${String(sessionSeq).padStart(2, '0')}.000Z`;
  return {
    id: partial.id ?? `s-${sessionSeq}`,
    userId: 'u',
    title: partial.title ?? `session ${sessionSeq}`,
    workingDir: partial.workingDir !== undefined ? partial.workingDir : '/repo/app',
    workspaceKind: partial.workspaceKind ?? 'project',
    model: 'm',
    effort: 'medium' as Session['effort'],
    permissionMode: 'default' as Session['permissionMode'],
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: partial.pinnedAt ?? null,
    userSendAt: partial.userSendAt ?? updatedAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    remoteHostId: partial.remoteHostId ?? null,
    extraDirs: partial.extraDirs ?? [],
    createdAt: partial.createdAt ?? updatedAt,
    updatedAt,
    _count: partial._count,
  };
}

describe('workdir browse remote safety', () => {
  it('opens the file tree on the selected project host even with identical task IDs and paths', () => {
    const local = session({ id: 'same' });
    const ssh = { ...local, id: 'ssh', remoteHostId: 'builder' };
    const studio = { ...local, deviceLinkDeviceId: 'studio' };
    const other = { ...local, deviceLinkDeviceId: 'laptop' };
    const rows = [local, other, ssh, studio];
    const project = { projectKey: 'device:studio:/repo/app', sessions: [studio] };
    expect(projectFilesRoute(project, 'same', rows)).toBe('/cc-agent/files/same?device=studio');
    expect(projectFilesRoute({ projectKey: 'remote:builder:/repo/app', sessions: [ssh] }, 'same', rows))
      .toBe('/cc-agent/files/ssh');
    expect(resolveDocModeFilesSession([local], 'same', [other, studio], 'studio')).toBe(studio);
    expect(resolveDocModeFilesSession([local], 'same', [other], 'studio')).toBeNull();
  });

  it('routes remote sessions through the remote file-service instead of local fs', () => {
    expect(routeSource).toContain('const remoteHostId = deviceId ? null : currentSession?.remoteHostId ?? null');
    expect(routeSource).toContain('useFileContent(browsableWorkdir, selectedPath, remoteHostId, deviceId)');
    expect(routeSource).toContain('remoteHostId={remoteHostId}');
    expect(routeSource).toContain('deviceId={deviceId}');
    const treeCall = sidebarBrowseSource.match(/useFileTree\(\{[^}]*\}/)?.[0] ?? '';
    expect(treeCall).toContain('workdir');
    expect(treeCall).toContain('remoteHostId');
    expect(treeCall).toContain('deviceId');
    expect(sidebarBrowseSource).toContain('useProjectFileList(workdir, remoteHostId, deviceId, {');
    expect(sidebarBrowseSource).toContain('remoteHostId || deviceId ? undefined : handleRevealInFolder');
  });

  it('opens a Windows device project using a task with another path spelling', () => {
    const task = { ...session({ id: 'first', workingDir: 'c:/work/test' }), deviceLinkDeviceId: 'studio' };
    const other = { ...task, deviceLinkDeviceId: 'laptop' };
    const project = { projectKey: 'device:studio:C:/Work/Test', sessions: [task] };
    expect(projectFilesRoute(project, 'first', [other], 'darwin')).toBe('/cc-agent/files/first?device=studio');
    expect(projectFilesRoute({ ...project, sessions: [] }, 'first', [other], 'darwin')).toBeNull();
  });

  it('uses project identity when listing same-project session tabs', () => {
    expect(routeSource).toContain('projectIdentityKeyForSession');
    expect(routeSource).toContain('projectIdentityKeyForSession(s) === currentProjectKey');
  });

  it('only offers local projects with active sessions in the doc-mode project switcher', () => {
    const projects = buildDocModeSwitchProjects([
      session({ id: 'active-local', workingDir: '/repo/app' }),
      session({ id: 'archived-local', workingDir: '/repo/old', status: 'archived' }),
      session({ id: 'active-remote', workingDir: '/repo/remote', remoteHostId: 'host-1' }),
      session({ id: 'empty-workdir', workingDir: null }),
      session({
        id: 'active-dialogue',
        workingDir: '/repo/dialogue-scratch',
        workspaceKind: 'dialogue',
      }),
    ]);

    expect(projects).toEqual([
      {
        projectKey: 'local:/repo/app',
        displayName: 'app',
        sessionId: 'active-local',
        activeSessionCount: 1,
      },
    ]);
  });

  it('includes pinned active sessions when building doc-mode switch projects', () => {
    const projects = buildDocModeSwitchProjects([
      session({
        id: 'pinned-only',
        workingDir: '/repo/pinned-only',
        pinnedAt: '2026-06-15T00:00:00.000Z',
      }),
      session({
        id: 'mixed-unpinned',
        workingDir: '/repo/mixed',
        updatedAt: '2026-06-15T00:00:01.000Z',
      }),
      session({
        id: 'mixed-pinned-newer',
        workingDir: '/repo/mixed',
        pinnedAt: '2026-06-15T00:00:00.000Z',
        updatedAt: '2026-06-15T00:00:02.000Z',
      }),
    ]);

    expect(projects.find((p) => p.projectKey === 'local:/repo/pinned-only')).toMatchObject({
      sessionId: 'pinned-only',
      activeSessionCount: 1,
    });
    expect(projects.find((p) => p.projectKey === 'local:/repo/mixed')).toMatchObject({
      sessionId: 'mixed-pinned-newer',
      activeSessionCount: 2,
    });
  });

  it('treats the checkmarked current project as a no-op even when another session is first', () => {
    expect(
      shouldIgnoreDocModeProjectSwitch(
        {
          projectKey: 'local:/repo/app',
          displayName: 'app',
          sessionId: 'most-recent-session',
          activeSessionCount: 2,
        },
        'local:/repo/app',
        'currently-browsed-session',
      ),
    ).toBe(true);
  });

  it('shows the doc-mode switcher when the only listed project is not current', () => {
    const projects = [
      {
        projectKey: 'local:/repo/active-target',
        displayName: 'active-target',
        sessionId: 'active-target-session',
        activeSessionCount: 1,
      },
    ];

    expect(
      hasSwitchableDocModeProject(
        projects,
        'local:/repo/archived-current',
        'archived-current-session',
      ),
    ).toBe(true);
    expect(
      hasSwitchableDocModeProject(
        projects,
        'local:/repo/active-target',
        'active-target-session',
      ),
    ).toBe(false);
  });

  it('resolves doc-mode file sessions from the all-session bucket', () => {
    const archivedCurrent = session({
      id: 'archived-current-session',
      workingDir: '/repo/archived-current',
      status: 'archived',
    });
    const activeTarget = session({
      id: 'active-target-session',
      workingDir: '/repo/active-target',
      status: 'active',
    });
    const archivedFilteredSessions = [archivedCurrent];
    const allSessions = [archivedCurrent, activeTarget];

    expect(
      resolveDocModeFilesSession(archivedFilteredSessions, 'active-target-session'),
    ).toBeNull();
    expect(resolveDocModeFilesSession(allSessions, 'active-target-session')).toBe(activeTarget);
  });

  it('uses null instead of path-like sentinels for navigation-away dirty checks', () => {
    expect(sidebarBrowseSource).not.toContain('__switch_project__');
    expect(sidebarBrowseSource).not.toContain('__nav-away__');
    expect(sidebarBrowseSource).toContain('confirmSwitchAway(currentSelectedFile, null)');
    expect(dirtyConfirmSource).toContain('nextRelPath: string | null');
  });


  it('checks the active file body preview before every file-switch host unmount', () => {
    expect(dirtyConfirmSource).toContain('hasUnsavedAnnotationPreview()');
    expect(routeSource).toContain('hasUnsavedAnnotationPreview()');
    expect(fileBodySource).toContain('focusAnnotationPreviewForHost(fileBodyHostId)');
    expect(fileBodySource).toContain('hostId={fileBodyHostId}');
    expect(markdownImageHostSource).toContain('PreviewHostScope.Provider value={hostId}');
    expect(markdownImageHostSource).toContain('requestId: ++requestIdRef.current');
    expect(markdownImageHostSource).toContain('imageSourceSnapshotFields(opening)');
    expect(imagePreviewSource).toContain('PreviewHostScope.Provider value={hostId ?? null}');
    const imagePreviewCalls = fileBodySource.match(/<ImagePreview[\s\S]*?\/>/g) ?? [];
    expect(imagePreviewCalls.length).toBe(3);
    for (const call of imagePreviewCalls) {
      expect(call).toMatch(/hostId=\{(fileBodyHostId|hostId)\}/);
    }
  });

  it('guards every SVG source-mode transition before unmounting the preview host', () => {
    const guardCalls = fileBodySource.match(/focusAnnotationPreviewForHost\(fileBodyHostId\)/g) ?? [];
    expect(guardCalls.length).toBeGreaterThanOrEqual(4);
    expect(fileBodySource).toContain(
      'if (mermaidModalOpen() || getTextPreviewHost() || focusAnnotationPreviewForHost(fileBodyHostId))',
    );
    expect(fileBodySource).toContain('if (focusAnnotationPreviewForHost(fileBodyHostId)) return;');
    expect(fileBodySource).toContain('setSvgSource((value) => !value)');
  });

  it('guards generated-file folds and gives tray activations a fresh request', () => {
    const foldGuardCalls =
      generatedFilesCardSource.match(/focusAnnotationPreviewForHosts\(/g) ?? [];
    expect(foldGuardCalls.length).toBe(3);
    expect(generatedFilesCardSource).toContain('hostId={chipHostId(file)}');
    expect(generatedFilesCardSource).toContain('hostId={chipHostId(f)}');
    expect(
      generatedFilesCardSource.match(/hostId=\{chipHostId\((file|f)\)\}/g)?.length,
    ).toBe(4);
    expect(generatedFilesCardSource).toContain('PreviewHostScope.Provider value={hostId}');
    expect(composerAttachmentsSource).toContain('setImageRequestId((id) => id + 1)');
    expect(composerAttachmentsSource).toContain('requestId={imageRequestId}');
  });

  it('scopes generated-file fold guards to chips being removed', () => {
    expect(generatedFilesCardSource).toContain(
      'const chipHostId = (file: GeneratedFileRef): string =>',
    );
    expect(generatedFilesCardSource).toContain(
      'primary.slice(MAX_VISIBLE_BOT_ARTIFACTS).map(chipHostId)',
    );
    expect(generatedFilesCardSource).toContain(
      'focusAnnotationPreviewForHosts(hiddenPrimaryHostIds)',
    );
    expect(generatedFilesCardSource).toContain(
      'focusAnnotationPreviewForHosts(related.map(chipHostId))',
    );
    expect(generatedFilesCardSource).toContain(
      'filesForList.slice(MAX_VISIBLE_FILES).map(chipHostId)',
    );
  });

  it('guards companion edit transitions that move image attachment hosts', () => {
    expect(userMessageSource).toContain('const userMessageHostId = useId();');
    expect(userMessageSource).toContain(
      '<PreviewHostScope.Provider value={userMessageHostId}>',
    );
    expect(userMessageSource).toContain(
      'focusAnnotationPreviewForHost(userMessageHostId)',
    );
    expect(userMessageSource).toContain('setEditingWithPreviewGuard(true)');
    expect(
      userMessageSource.match(/setEditingWithPreviewGuard\(false\)/g)?.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('guards sidebar tab teardown with one tab-scoped preview predicate', () => {
    expect(rightSidebarShellSource).toContain(
      'if (focusAnnotationPreviewForHost(tabId)) return;',
    );
    expect(
      rightSidebarShellSource.match(/focusAnnotationPreviewForHosts\(targets\)/g)?.length,
    ).toBe(2);
    expect(rightSidebarShellSource).toContain(
      '<WorkGroupPreviewAncestors.Provider value={previewAncestorHosts}>',
    );
    expect(rightSidebarShellSource).toContain(
      '<PreviewHostScope.Provider value={tab.id}>',
    );
  });

  it('publishes the owning session to sidebar preview guards', () => {
    expect(rightSidebarShellSource).toContain(
      '[...parentPreviewAncestors, sessionId, tab.id]',
    );
    expect(retainedTabHostsSource).toContain(
      'hasUnsavedAnnotationPreviewForHosts([host.sessionId, host.tab.id])',
    );
    expect(retainedTabHostsSource).toContain(
      'previous.current = hosts;',
    );
    expect(annotationGuardSource).toContain(
      'export function hasUnsavedAnnotationPreviewForHosts(',
    );
    expect(annotationGuardSource).toContain(
      'matchesUnsavedPreviewHosts(candidate, ids)',
    );
  });

  it('routes background session navigation through one annotation guard', () => {
    expect(embeddedNavigationSource).toContain(
      'export function useGuardedSessionNavigate(',
    );
    expect(embeddedNavigationSource).toContain(
      'focusAnnotationPreviewForHost(currentSessionId)',
    );
    expect(embeddedNavigationSource).toContain(
      "window.location.hash.slice(1).split(/[?#]/, 1)[0]",
    );
    expect(embeddedNavigationSource).not.toContain('useLocation()');
    expect(sessionLinkSource).toContain('useGuardedSessionNavigate()');
    expect(handoffCardSource).toContain('useGuardedSessionNavigate()');
    expect(automationBadgeSource).toContain('useGuardedSessionNavigate()');
    expect(sessionViewSource).toContain('navigate: guardedNavigate,');
  });

  it('guards the previews in replaced Worker panes for both route and toolbar navigation', () => {
    expect(featureLayoutSource).toContain(
      'focusOrcaWorkerPreviewBeforeSelection(leadSessionId, workerIntent.workerSessionId)',
    );
    expect(workerPanelSource).toContain(
      'focusOrcaWorkerPreviewBeforeSelection(leadSessionId, target?.sessionId ?? null)',
    );
    expect(workerAnnotationGuardSource).toContain(
      'focusAnnotationPreviewForHosts(replacedHosts)',
    );
  });

  it('binds guarded navigation in extracted session-view send harnesses', () => {
    expect(sessionSlashDispatchSource).toContain('guardedNavigate: vi.fn()');
    expect(sessionBaselineRecoverySource).toContain('guardedNavigate: navigate');
  });

  it('keeps preview replacement guards tied to their single owners', () => {
    expect(retainedTabHostsSource).toContain('previous.current = hosts;');
    expect(workGroupBlockSource).toContain(
      'const blockDisclosureChange = useCallback((nextExpanded: boolean)',
    );
    expect(workGroupBlockSource).toContain(
      '(effectiveExpanded || isLivePreviewVisible || hasRunningPreview) && focusAnnotationPreviewForHost(blockId)',
    );
    expect(imageLightboxSource).toContain(
      'const externalRemoved = previousPublished.filter(',
    );
    expect(imageLightboxSource).not.toContain(
      'const externalRemoved = baselineStrokesRef.current.filter(',
    );
  });

  it('deduplicates reconciled strokes against the parent base', () => {
    expect(imageLightboxSource).toContain('...added.filter(');
    expect(imageLightboxSource).toContain(
      '!parentBase.some((base) => sameStrokePoints(base, stroke))',
    );
    expect(imageLightboxSource).not.toContain('reconciled = [...parentBase, ...added];');
  });

  it('keeps tail-mode and companion-route guards wired to their owners', () => {
    expect(workGroupBlockSource).toContain('tailChangesMode && focusPersistentAnnotationPreviewForHost(blockId)');
    expect(workGroupBlockSource).toContain(
      'if (blockDisclosureChange(!effectiveExpanded)) return false;',
    );
    expect(workGroupBlockSource).toContain('if (!target || blockDisclosureChange(true)) return;');
    expect(workGroupBlockSource).toContain('immediateReveal === undefined && blockDisclosureChange(true)');
    expect(annotationGuardSource).toContain(
      'export function focusPersistentAnnotationPreviewForHost(',
    );
    expect(embeddedNavigationSource).toContain('view?.sessionId ?? getSessionRouteOwnerId(ownerPath)');
  });

  it('ties preview guards to the exact host and navigation event', () => {
    expect(activeFileBodyHandleSource).toContain('const handles = new Map<string, FileBodyHandle>();');
    expect(activeFileBodyHandleSource).toContain(
      'export function setActiveFileBodyHandle(hostId: string, handle: FileBodyHandle | null): void',
    );
    expect(mainLayoutSource).toContain('focusAnnotationPreviewForHost(tabId)');
    expect(embeddedNavigationSource).toContain(
      'function isSameSessionMessageJump(',
    );
    expect(embeddedNavigationSource).toContain('!sameSessionMessageJump &&');
  });

  it('guards single-pane session navigation with one session-scoped predicate', () => {
    expect(sidebarUpperSource).toContain(
      'const guardedNavigate = useGuardedSessionNavigate(',
    );
    expect(sidebarUpperSource).toContain(
      'sessionId: viewedSessionId ?? viewedBotSessionId',
    );
    expect(sidebarUpperSource.match(/guardedNavigate\(/g)?.length).toBeGreaterThanOrEqual(15);
    expect(sidebarUpperSource.match(/navigate=\{guardedNavigate\}/g)?.length).toBeGreaterThanOrEqual(4);
    expect(messageStreamSource).toContain(
      '<WorkGroupPreviewAncestors.Provider value={sessionPreviewAncestors}>',
    );
    expect(messageStreamSource).toContain(
      '<PreviewHostScope.Provider value={sessionId ?? null}>',
    );
  });

  it('guards only teardown that removes an annotation host', () => {
    expect(userMessageSource).toContain('const orcaBodyHostId = useId();');
    expect(userMessageSource).toContain(
      'onClick={() => setOrcaExpandedWithPreviewGuard((value) => !value)}',
    );
    expect(userMessageSource).toContain(
      '<PreviewHostScope.Provider value={orcaBodyHostId}>',
    );
    expect(embeddedNavigationSource).toContain('const retainedInSplitPane = !documentMode && targetSessionId');
    expect(embeddedNavigationSource).toContain(
      'getSplitPanes(splitGroupStore.getSnapshot().root).some(',
    );
  });

  it('keeps empty workdir from reading local files', () => {
    expect(fileContentSource).toContain('if (!workdir || !relPath)');
  });

  it('文件树标题图标钮带可见的键盘焦点环', () => {
    const source = readFileSync(
      resolve(
        __dirname,
        '..',
        'features',
        'cc-agent',
        'workdir-browse',
        'fileTreeHeaderButtonClass.ts',
      ),
      'utf8',
    );
    expect(source).toContain('focus-visible:outline-none');
    expect(source).toContain('focus-visible:ring-2');
    expect(source).toContain('focus-visible:ring-[var(--focus-ring)]');
  });

  it('persists expanded-set rename under the effective reveal scope', () => {
    expect(sidebarBrowseSource).toContain(
      'const scopedShowIgnoredDirs = showIgnoredDirs && tree.showIgnoredDirsSupported !== false;',
    );
    expect(sidebarBrowseSource).not.toMatch(/loadExpandedSet\(workdir, \{ showIgnoredDirs \}\)/);
    expect(sidebarBrowseSource).not.toMatch(/saveExpandedSet\(workdir, next, \{ showIgnoredDirs \}\)/);
  });
});
