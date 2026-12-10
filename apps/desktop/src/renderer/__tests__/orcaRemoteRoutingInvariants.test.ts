import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const R = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(R, rel), 'utf8').replace(/\r\n/g, '\n');

const CONSUMERS = [
  'features/cc-agent/hooks/useWorkers.ts',
  'features/cc-agent/hooks/useOrcaWorkerSelection.ts',
  'features/cc-agent/hooks/useOrcaLeadWorkerMap.ts',
  'features/cc-agent/OrcaSplitView.tsx',
  'features/cc-agent/CCAgentSessionView.tsx',
  'features/cc-agent/CCAgentIndexRedirect.tsx',
  'lib/orcaSessionIdentity.ts',
];

describe('orca 远程路由接线不变式', () => {
  it('消费点不再直连 window.electronAPI.localDb.orcaWorkflows(全部经 orcaWorkflowsFor)', () => {
    const offenders = CONSUMERS.filter((f) =>
      read(f).includes('electronAPI.localDb.orcaWorkflows'),
    );
    expect(offenders).toEqual([]);
  });

  it('读 / 管理消费点用 orcaWorkflowsFor(ctx) 路由', () => {
    for (const f of [
      'features/cc-agent/hooks/useOrcaWorkerSelection.ts',
      'features/cc-agent/hooks/workerProjectionStore.ts',
      'features/cc-agent/CCAgentSessionView.tsx',
      'features/cc-agent/CCAgentIndexRedirect.tsx',
      'lib/orcaSessionIdentity.ts',
    ]) {
      expect(read(f), f).toContain('orcaWorkflowsFor(');
    }
  });

  it('useWorkers worker 变更经 subscribeOrcaWorkerChanged(本机/远程分流),不直订本机 IPC', () => {
    const useWorkers = read('features/cc-agent/hooks/useWorkers.ts');
    expect(useWorkers).toContain("from './workerProjectionStore'");
    const src = read('features/cc-agent/hooks/workerProjectionStore.ts');
    expect(src).toContain('subscribeOrcaWorkerChanged(');
    expect(src).not.toContain('onOrcaWorkerChanged');
  });

  it('协同开关的 enable / disable 都用粘滞归属,不用非粘滞 makerApiFor', () => {
    const view = read('features/cc-agent/CCAgentSessionView.tsx');
    expect(view).toContain('const orcaDeviceId = getStickySessionDeviceId(collabSessionId);');
    expect(view).toContain('await enableRemoteCollabForSession({');
    expect(view).toContain('deviceId: orcaDeviceId,');
    expect(view).not.toContain('makerApiFor(collabSessionId).enableOrca(');
    expect(view).toContain('getStickySessionDeviceId(collabSessionId)');

    const handoff = read('features/cc-agent/remoteCollabHandoff.ts');
    expect(handoff).toContain('makerApiForDevice(p.deviceId).enableOrca(');
    expect(handoff).not.toContain('makerApiFor(p.leadSessionId).enableOrca(');

    const stop = read('features/cc-agent/hooks/useStopOrcaCollab.ts');
    expect(stop).toContain('makerApiForSticky(leadSessionId).disableOrca(');
    expect(stop).not.toContain('makerApiFor(leadSessionId).disableOrca(');
  });

  it('远程起目标的订阅判据与 setGoal 的归属同口径(都用粘滞)', () => {
    const view = read('features/cc-agent/CCAgentSessionView.tsx');
    const goalConsumer = view.slice(
      view.indexOf('const pendingGoal = consumePendingGoal(sessionId);'),
    );
    const branch = goalConsumer.slice(0, goalConsumer.indexOf('const learnCardsRestoredRef'));
    expect(branch).toContain('const deviceId = getStickySessionDeviceId(sessionId);');
    expect(branch).not.toContain('const deviceId = getSessionDeviceId(sessionId);');
    expect(branch).toContain('createRemoteSessionSubscription(deviceId, sessionId)');
    expect(branch).toContain('await goalSubscription.subscribe(');
    expect(branch).toContain('goalSubscription?.release()');
    expect(branch).toContain('goalApiFor(sessionId).setGoal(');
  });

  it('makerApiForSticky 住在传输层(归属判定只有一处可改)', () => {
    const src = read('lib/makerTransport.ts');
    expect(src).toContain('export function makerApiForSticky(');
    expect(src).toContain('getStickySessionDeviceId(sessionId)');
  });

  it('makerTransport 路由器本体仍持有本机分支(orcaWorkflowsFor 内部允许直连 + onOrcaWorkerChanged)', () => {
    const src = read('lib/makerTransport.ts');
    expect(src).toContain('export function orcaWorkflowsFor(');
    expect(src).toContain('export function subscribeOrcaWorkerChanged(');
    expect(src).toContain('window.electronAPI.localDb.orcaWorkflows');
  });

  it('OrcaWorkflowRoute / OrcaSplitView 合并远程会话源(useRemoteProjectSessions),不只读本地', () => {
    for (const f of [
      'features/cc-agent/OrcaWorkflowRoute.tsx',
      'features/cc-agent/OrcaSplitView.tsx',
    ]) {
      expect(read(f), f).toContain('useRemoteProjectSessions');
      expect(read(f), f).toContain('mergeSessionSources');
    }
  });

  it('SessionContentHeader 删除后重定向用远程会话 metadata 解析 Orca route', () => {
    const src = read('features/cc-agent/SessionContentHeader.tsx');
    expect(src).toContain('useRemoteProjectSessions');
    expect(src).toContain('routeSessionById.get(nextSessionId)');
    expect(src).not.toContain('sessions.find((s) => s.id === nextSessionId)');
  });

  it('SessionContentHeader 删除当前隐藏会话时不从全量会话顺序选择跳转目标', () => {
    const src = read('features/cc-agent/SessionContentHeader.tsx');
    expect(src).toContain('const hasVisibleListContext = visibleSessionIds.includes(session.id)');
    expect(src).toContain('pickSessionIdAfterRemoval(\n      visibleSessionIds,');
    expect(src).not.toContain('const sessionIds = [...routeSessionById.keys()]');
  });

  it('detached 右侧栏窗口也挂远程项目镜像,让 Orca tab 按远程 session 来源路由', () => {
    const src = read('components/layout/SidebarWindowLayout.tsx');
    expect(src).toContain(
      "import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects'",
    );
    expect(src).toContain("useDeviceLinkRemoteProjects(windowVisible, 'sidebar');");
  });

  it('右侧栏协同 tab close 不带路由副作用,避免 detached 窗口跳回 MainLayout', () => {
    const src = read('features/right-sidebar/plugins/orca-workers/OrcaWorkersTabBody.tsx');
    expect(src).toContain('useStopOrcaCollabWithoutNavigation');
    expect(src).not.toContain('useStopOrcaCollab({');
    expect(src).toContain('isSidebarWindow() ? (');
    expect(src).toContain('<MemoryRouter initialEntries={[`/cc-agent/${ctx.sessionId}`]}>');
    expect(src).toContain('<RoutedOrcaWorkerPanel {...workerPanelProps} />');
  });

  it('detached 子窗口消费 browser/file/orca intent,主窗口 helper 不直接写子窗宿主 store', () => {
    const layout = read('components/layout/SidebarWindowLayout.tsx');
    expect(layout).toContain('executeSidebarCommand(cmd)');
    const executor = read('features/right-sidebar/lib/executeSidebarCommand.ts');
    expect(executor).toContain("command.type === 'open-web-browser'");
    expect(executor).toContain("command.type === 'open-file-browser'");
    expect(executor).toContain('searchJump: command.searchJump');

    const fileMenu = read('components/chat/useFileChipContextMenu.tsx');
    expect(fileMenu).not.toContain('rightSidebarWindow.getState');
    expect(fileMenu).not.toContain("type: 'open-file-browser'");
  });

  it('worker 内嵌聊天只把侧栏动作重定向到可见 Lead bucket,不改内容 session 身份', () => {
    const panel = read('features/cc-agent/OrcaWorkerPanel.tsx');
    expect(panel).toContain('sessionIdProp={workerSessionId}');
    expect(panel).toContain('sidebarTargetSessionId={leadSessionId}');

    for (const file of [
      'components/chat/useOpenWithMenu.tsx',
      'components/chat/useFileChipContextMenu.tsx',
      'components/chat/MarkdownRenderer.tsx',
      'components/chat/ImageLightbox.tsx',
    ]) {
      expect(read(file), file).toContain('useSidebarTargetSessionId');
    }

    const markdown = read('components/chat/MarkdownRenderer.tsx');
    const inlineCodeStart = markdown.indexOf('function InlineCodeWithTarget(');
    const inlineCodeEnd = markdown.indexOf('\nexport const MarkdownRenderer', inlineCodeStart);
    const inlineCode = markdown.slice(inlineCodeStart, inlineCodeEnd);
    expect(inlineCode).toContain(
      'const sidebarTargetSessionId = useSidebarTargetSessionId(fileCtx.disableFileSidebar ? undefined : sessionId ?? fileCtx.sessionId);',
    );
    expect(inlineCode).toContain('{ ...fileCtx, sidebarTargetSessionId }');
  });
});
