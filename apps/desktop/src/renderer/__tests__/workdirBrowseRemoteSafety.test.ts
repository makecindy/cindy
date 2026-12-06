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

const workerSelectionSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'hooks', 'useOrcaWorkerSelection.ts'),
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
    // 旧安全语义是"remote 直接 redirect 走人"(防止拿远端路径读本机 fs);
    // 现在 remote 会话由 main 按 remoteHostId 路由到远端 file-service,新的
    // 安全语义变成:doc 模式的读(useFileContent)与写(FileBodyView 保存)
    // 必须显式携带 remoteHostId,漏传 = 远端路径落到本机 fs 上。
    // 三路归属:device-link 会话 deviceId 优先(嵌套时其 remoteHostId 是被控端的
    // SSH host,由被控端 device-op 二跳,控制端不得把它发给自己的 main)。
    expect(routeSource).toContain('const remoteHostId = deviceId ? null : currentSession?.remoteHostId ?? null');
    expect(routeSource).toContain('useFileContent(browsableWorkdir, selectedPath, remoteHostId, deviceId)');
    expect(routeSource).toContain('remoteHostId={remoteHostId}');
    expect(routeSource).toContain('deviceId={deviceId}');
    // sidebar 侧同理:树 / 文件名索引 / 搜索 / 增删改全部带 remoteHostId,
    // 且"显示所在文件夹"这类本机-only 菜单在 remote 下不可用。
    // useFileTree 的参数会被格式化折行,取调用块本身断言而不是整行文本。
    const treeCall = sidebarBrowseSource.match(/useFileTree\(\{[^}]*\}/)?.[0] ?? '';
    expect(treeCall).toContain('workdir');
    expect(treeCall).toContain('remoteHostId');
    expect(treeCall).toContain('deviceId');
    expect(sidebarBrowseSource).toContain('useProjectFileList(workdir, remoteHostId, deviceId, {');
    expect(sidebarBrowseSource).toContain('remoteHostId || deviceId ? undefined : handleRevealInFolder');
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


  // 测试价值
  // - 生产入口与可观察结果：文件树切文件、搜索跳转和关闭 active tab 前，
  //   active FileBodyView 的嵌套图片未保存预览会阻止宿主卸载。
  // - Bug／规则依据：#11952 round 52 review PRRT_kwDOTgdRUs7AC6XS。
  // - 现有覆盖缺口：切文件守卫只检查文本编辑器 dirty，Markdown 图片预览没有宿主身份。
  // - 最小失败输入：FileBodyView 内打开图片并标注 -> 选择另一个文件；修复前直接卸载宿主。
  // - tier：guard；本文件集中校验跨兄弟组件的切文件守卫契约，失效会丢失未保存笔迹。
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

  // 测试价值
  // - 生产入口与可观察结果：FileBodyView 的 Source 按钮、查找快捷键和跳转 effect 三条
  //   svgSource 切换路径都先走文件体宿主守卫，避免卸载带未保存标注的 SVG 预览。
  // - Bug／规则依据：#11952 round 58 review PRRT_kwDOTgdRUs7AGRCS。
  // - 现有覆盖缺口：上一轮只保护文件切换，未覆盖同一文件内的预览/源码切换。
  // - 最小失败输入：SVG 预览标注后点 Source；修复前直接 setSvgSource 卸载 ImagePreview。
  // - tier：guard；本文件集中校验跨兄弟组件的宿主守卫契约。
  it('guards every SVG source-mode transition before unmounting the preview host', () => {
    const guardCalls = fileBodySource.match(/focusAnnotationPreviewForHost\(fileBodyHostId\)/g) ?? [];
    expect(guardCalls.length).toBeGreaterThanOrEqual(4);
    expect(fileBodySource).toContain(
      'if (mermaidModalOpen() || getTextPreviewHost() || focusAnnotationPreviewForHost(fileBodyHostId))',
    );
    expect(fileBodySource).toContain('if (focusAnnotationPreviewForHost(fileBodyHostId)) return;');
    expect(fileBodySource).toContain('setSvgSource((value) => !value)');
  });

  // 测试价值
  // - 生产入口与可观察结果：生成文件列表的折叠按钮与托盘缩略图激活分别守住未保存预览、
  //   分配新 requestId；这两条路径上一轮会直接卸载 chip 或保留旧集合页。
  // - Bug／规则依据：#11952 round 59 review PRRT_kwDOTgdRUs7AGg05 / PRRT_kwDOTgdRUs7AGg1A。
  // - 现有覆盖缺口：既有静态守卫只覆盖文件浏览宿主与 Markdown 图片宿主，没有生成文件 / 托盘入口。
  // - 最小失败输入：展开第七张图并标注后点 Show less；或翻到 B 后重点 A 托盘缩略图。
  // - tier：guard；本文件集中校验跨兄弟组件的宿主身份契约。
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

  // 测试价值
  // - 生产入口与可观察结果：普通/伙伴成果/相关文件三种折叠只检查实际会被卸载的 chip 宿主；
  //   前六张保留 chip 的未保存标注不再阻止收起。
  // - Bug／规则依据：#11952 round 60 review PRRT_kwDOTgdRUs7AG_TV。
  // - 现有覆盖缺口：上一轮所有 chip 共享 generatedFilesHostId，守卫无法区分保留项与移除项。
  // - 最小失败输入：展开超过阈值的列表，标注第一张图，点 Show less；修复前折叠被误拦截。
  // - tier：guard；复用本文件已读取的源码，不新增 sourceReads。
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

  // 测试价值
  // - 生产入口与可观察结果：伙伴私聊进入/退出编辑会把附件从气泡内布局切到兄弟布局；
  //   两个布局共用宿主 ID，所有 setEditing 入口先守住未保存标注预览。
  // - Bug／规则依据：#11952 round 62 review PRRT_kwDOTgdRUs7AH9kv。
  // - 现有覆盖缺口：上一轮只保护工作区文件/生成文件宿主，UserMessage 编辑态仍直接卸载 ChatImageView。
  // - 最小失败输入：历史图打开并标注 -> 点编辑；修复前 setEditing(true) 立即卸载预览宿主。
  // - tier：guard；复用本文件已读取的源码，不新增 sourceReads。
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

  // 测试价值
  // - 生产入口与可观察结果：关闭单个侧栏页签、关闭其他、关闭所有及历史页签清理都要先守住
  //   viewer-local 未保存标注；每个 tab 子树发布稳定宿主与祖先宿主标识。
  // - Bug／规则依据：#11952 round 66 review PRRT_kwDOTgdRUs7AKVpy。
  // - 现有覆盖缺口：文件浏览器 interceptor 测试只覆盖注册入口，未覆盖 Shell 的批量关闭与宿主发布。
  // - 最小失败输入：带未保存预览的 tab -> close others/all；修复前批量入口直接 closeTab。
  // - tier：guard；新增一份 guard-tier 源码读取，断言跨文件接线。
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

  // 测试价值
  // - 生产入口与可观察结果：右侧栏普通图片预览页签即使没有 pooled webview guest，也会把
  //   owning session 发布到 preview ancestors；任务切换前会话守卫和后台 body 保留用同一宿主谓词。
  // - Bug／规则依据：#11952 round 70 review PRRT_kwDOTgdRUs7ALjVs。
  // - 现有覆盖缺口：上一轮只覆盖 tab.id 宿主与批量关闭，未覆盖 session-only ancestry 和
  //   无 pooled guest 的后台 body 卸载。
  // - 最小失败输入：file-browser 图片预览 -> 点另一个任务；修复前 ancestry 无 sessionId 且 body 被 drop。
  // - tier：guard；新增两份 guard-tier 源码读取，断言跨文件接线。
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

  // 测试价值
  // - 生产入口与可观察结果：正文任务链接、交接卡、自动化来源和 /jump-session 共用 guarded
  //   navigate；Orca Worker 切换前检查当前 worker session 的未保存预览宿主。
  // - Bug／规则依据：#11952 round 72 review PRRT_kwDOTgdRUs7AMixP、PRRT_kwDOTgdRUs7AMixU。
  // - 现有覆盖缺口：上一轮只覆盖左侧栏 guardedNavigate 与右侧栏 session/tab ancestry，未覆盖
  //   正文链接和同页签 Worker 替换。
  // - 最小失败输入：当前会话有未保存预览 -> 点正文任务链接 / 切换 Worker；修复前直接卸载宿主。
  // - tier：guard；新增跨文件源码读取，断言同一守卫接线。
  it('routes background session navigation through one annotation guard', () => {
    expect(embeddedNavigationSource).toContain(
      'export function useGuardedSessionNavigate(): NavigateFunction',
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
    expect(workerSelectionSource).toContain(
      'focusAnnotationPreviewForHost(workerSessionId)',
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：执行 CCAgentSessionView 真实 handleSend 闭包的两组 guard-tier
  //   harness 必须绑定 guardedNavigate；否则 /jump-session 分支会在 Source-contract guards 报 ReferenceError。
  // - Bug／规则依据：#11952 round 73 `Source-contract guards` / run 47581764532。
  // - 现有覆盖缺口：上一轮只给侧栏 AST harness 补了 guardedNavigate，漏了 session view 的两份 harness。
  // - 最小失败输入：执行 handleSend 源码闭包 -> tryHandleNavigationCommand 分支引用 guardedNavigate。
  // - tier：guard；新增两份 guard-tier 源码读取，断言跨文件接线。
  it('binds guarded navigation in extracted session-view send harnesses', () => {
    expect(sessionSlashDispatchSource).toContain('guardedNavigate: vi.fn()');
    expect(sessionBaselineRecoverySource).toContain('guardedNavigate: navigate');
  });

  // 测试价值
  // - 生产入口与可观察结果：非浏览器页签保留候选、工作过程展开替换守卫、标注外部删除判据
  //   分别由单一 owner 接线，避免三个同族问题再次只修半边。
  // - Bug／规则依据：#11952 round 74 review PRRT_kwDOTgdRUs7ANOy2 / ANOy6 / ANOy8。
  // - 现有覆盖缺口：上一轮只覆盖已有 unsaved marker 的页签和展开后的折叠守卫。
  // - 最小失败输入：非浏览器页签打开预览后切 pane / 折叠预览展开 / 本地 Undo 后兄弟新增。
  // - tier：guard；新增跨文件源码读取，断言同一套不变量。
  it('keeps preview replacement guards tied to their single owners', () => {
    expect(retainedTabHostsSource).toContain('previous.current = hosts;');
    expect(workGroupBlockSource).toContain(
      'const willUnmountLivePreview = !effectiveExpanded && isLivePreviewVisible;',
    );
    expect(workGroupBlockSource).toContain(
      '(effectiveExpanded || willUnmountLivePreview) &&',
    );
    expect(imageLightboxSource).toContain(
      'const externalRemoved = previousPublished.filter(',
    );
    expect(imageLightboxSource).not.toContain(
      'const externalRemoved = baselineStrokesRef.current.filter(',
    );
  });

  // 测试价值
  // - 生产入口与可观察结果：兄弟编辑器合并草稿时，本地重做只补齐 parentBase 尚不存在的笔迹；
  //   同一笔迹被第一个编辑器恢复后，第二个编辑器不得重复发布。
  // - Bug／规则依据：#11952 round 76 review PRRT_kwDOTgdRUs7APerJ。
  // - 现有覆盖缺口：旧源码契约只断言外部删除来自 last published snapshot，没有约束 parentBase + added 的并集。
  // - 最小失败输入：saved X -> 两编辑器 Undo -> 先后 Redo；修复前 reconciled 为 [X, X]。
  // - tier：guard；复用本文件已读取的 imageLightboxSource，不新增 sourceReads。
  it('deduplicates reconciled strokes against the parent base', () => {
    expect(imageLightboxSource).toContain('...added.filter(');
    expect(imageLightboxSource).toContain(
      '!parentBase.some((base) => sameStrokePoints(base, stroke))',
    );
    expect(imageLightboxSource).not.toContain('reconciled = [...parentBase, ...added];');
  });

  // 测试价值
  // - 生产入口与可观察结果：运行摘要的 tail 模式切换先查 persistent narration 专属守卫；
  //   正文导航守卫仍从当前路径解析 session owner，避免 companion 路由出现身份空洞。
  // - Bug／规则依据：#11952 round 76 review PRRT_kwDOTgdRUs7AN6q_ / AN6rC。
  // - 现有覆盖缺口：旧源码契约只断言通用宿主守卫，未断言 tail 专属守卫与当前路径身份解析。
  // - 最小失败输入：collapsed/expanded 切换且 tail 有 persistent 预览，或当前路径为 /bots/.../session/...。
  // - tier：guard；复用本文件已读取的源码，不新增 sourceReads。
  it('keeps tail-mode and companion-route guards wired to their owners', () => {
    expect(workGroupBlockSource).toContain('tailModeChangesOnToggle &&');
    expect(workGroupBlockSource).toContain(
      'focusPersistentAnnotationPreviewForHost(blockId)',
    );
    expect(annotationGuardSource).toContain(
      'export function focusPersistentAnnotationPreviewForHost(',
    );
    expect(embeddedNavigationSource).toContain('getSessionRouteOwnerId(currentPath)');
  });

  // 测试价值
  // - 生产入口与可观察结果：文件正文 dirty/标注句柄按 hostId 注册，detach 入口先守标注，
  //   同会话 searchJump 不触发 teardown 守卫。
  // - Bug／规则依据：#11952 round 75 review PRRT_kwDOTgdRUs7ANjMj / ANjMp / ANjMs。
  // - 现有覆盖缺口：旧实现用 renderer-global singleton、无 detach 守卫、守卫不区分同会话跳转。
  // - 最小失败输入：隐藏 B 后注册 / detach unsaved tab / 同 path searchJump with unsaved marker。
  // - tier：guard；新增跨文件源码读取，断言同一套不变量。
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

  // 测试价值
  // - 生产入口与可观察结果：单 pane 任务切换时，侧栏所有 navigate 路径先守住当前会话的
  //   viewer-local 未保存图片标注；MessageStream 把 sessionId 发布为直接宿主与祖先宿主。
  // - Bug／规则依据：#11952 round 68 review PRRT_kwDOTgdRUs7AKw3J。
  // - 现有覆盖缺口：分屏与右侧栏守卫只覆盖各自卸载路径，单 pane 左栏 navigate 没有会话级守卫。
  // - 最小失败输入：当前会话有未保存预览标记 -> 点另一个任务；修复前直接 navigate 卸载 MessageStream。
  // - tier：guard；新增两份 guard-tier 源码读取，断言跨文件接线。
  it('guards single-pane session navigation with one session-scoped predicate', () => {
    expect(sidebarUpperSource).toContain(
      'const guardedNavigate = useStableCallback(',
    );
    expect(sidebarUpperSource).toContain(
      'focusAnnotationPreviewForHost(activeSessionId ?? null)',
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

  // 测试价值
  // - 生产入口与可观察结果：Orca 卡片正文拥有独立预览宿主，折叠前先守住未保存图片标注；
  //   侧栏切到已保留分屏任务不再被会话级守卫误挡。
  // - Bug／规则依据：#11952 round 70 review PRRT_kwDOTgdRUs7ALTV- / PRRT_kwDOTgdRUs7ALTWB。
  // - 现有覆盖缺口：会话级守卫只验证发布 host，未覆盖 Orca Markdown body 与已保留 pane 例外。
  // - 最小失败输入：Orca body 未保存预览 -> 折叠；或 A/B 分屏中点 B；修复前前者丢标注、后者被挡。
  // - tier：guard；复用本文件已读取的源码，不新增 sourceReads。
  it('guards only teardown that removes an annotation host', () => {
    expect(userMessageSource).toContain('const orcaBodyHostId = useId();');
    expect(userMessageSource).toContain(
      'onClick={() => setOrcaExpandedWithPreviewGuard((value) => !value)}',
    );
    expect(userMessageSource).toContain(
      '<PreviewHostScope.Provider value={orcaBodyHostId}>',
    );
    expect(sidebarUpperSource).toContain('retainedInSplitPane');
    expect(sidebarUpperSource).toContain(
      'getSplitPanes(splitGroupStore.getSnapshot().root).some(',
    );
  });

  it('keeps empty workdir from reading local files', () => {
    expect(fileContentSource).toContain('if (!workdir || !relPath)');
  });

  it('文件树标题图标钮带可见的键盘焦点环', () => {
    // G3 全局规则把非输入元素的 outline 一律去掉了(focus-visible:outline-none 必
    // 自配):纯图标钮若不自带环,键盘 Tab 时就没有任何可见焦点指示 —— 包括新增的
    // 「显示被忽略的目录」开关(评审 P1)。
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

  it('persists expanded-set rename under the effective reveal scope', () => {    // device-link 老被控端不支持「显示被忽略的目录」时，useFileTree 会退回隐藏态
    // store；rename 迁移若仍按用户偏好写 reveal scope，迁移会落在不生效的那一格
    // （隐藏 scope 仍存旧路径，面板重挂载后请求已不存在的目录、新目录展开态丢失）。
    expect(sidebarBrowseSource).toContain(
      'const scopedShowIgnoredDirs = showIgnoredDirs && tree.showIgnoredDirsSupported !== false;',
    );
    expect(sidebarBrowseSource).not.toMatch(/loadExpandedSet\(workdir, \{ showIgnoredDirs \}\)/);
    expect(sidebarBrowseSource).not.toMatch(/saveExpandedSet\(workdir, next, \{ showIgnoredDirs \}\)/);
  });
});
