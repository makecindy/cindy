import { useEffect, useLayoutEffect, useState } from 'react';
import { Route, Routes, useOutletContext } from 'react-router-dom';
import { ctx, mountPage } from '../../ui-page/harness';
import { MainLayout } from '../../../src/renderer/components/layout/MainLayout';
import { openPluginUiView } from '../../../src/renderer/features/right-sidebar/lib/openPluginUiView';
import { useTabGroupHost } from '../../../src/renderer/features/right-sidebar/tabGroupHost';
import { useBotPluginFocusedSession } from '../../../src/renderer/features/bots/useBotPluginFocusedSession';
import { SessionRightSidebarRegistration } from '../../../src/renderer/features/cc-agent/SessionRightSidebarRegistration';
import { addGlobalPluginTab, removeGlobalTab, setActiveGlobalTabId, useGlobalTabs } from '../../../src/renderer/features/right-sidebar/globalTabs';
import { createDefaultLayout } from '../../../src/shared/layoutTree';
import type { InstalledGhost } from '../../../src/shared/ghost';

const rightCompanionSwitch = ctx.case === 'companion-switch-right' || ctx.case === 'companion-switch-right-explicit';
const mainView =
  ctx.case === 'companion-switch' ? { html: 'index.html', open: 'sidebar' as const, side: 'left' as const }
    : ctx.case === 'companion-switch-right' ? { html: 'index.html', open: 'sidebar' as const }
      : ctx.case === 'companion-switch-right-explicit' ? { html: 'index.html', open: 'sidebar' as const, side: 'right' as const }
        : undefined;
const ghost = { enabled: true, dir: '/fixture/board', approval: { state: 'approved', revision: 'one' },
  manifest: { id: 'board', name: 'Board', version: '1',
    ...(mainView ? { mainView } : {}),
    mcpApps: {
      ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
      host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
    },
  },
} as InstalledGhost;
let layout = createDefaultLayout();
const layoutListeners = new Set<(state: { layout: typeof layout }) => void>();

function CompanionSwitch() {
  const [stage, setStage] = useState<'first' | 'pending' | 'remote' | 'second' | 'away'>('first');
  useBotPluginFocusedSession(null, stage === 'remote');
  const { setRightSidebarAvailable, setRightSidebarSessionId, onToggleRightSidebar } = useOutletContext<{
    setRightSidebarAvailable: (available: boolean) => void;
    setRightSidebarSessionId: (id: string | null) => void;
    onToggleRightSidebar: () => void;
  }>();
  const declare = useTabGroupHost()?.setCompanionVerificationPending;
  useLayoutEffect(() => {
    if (stage !== 'pending' || !declare) return;
    declare(true);
    return () => declare(false);
  }, [declare, stage]);
  return <div className="p-6">
    <SessionRightSidebarRegistration key={stage} ownsRoute={stage !== 'away'} readOnly={stage === 'pending' || stage === 'remote'}
      sessionId={stage} workdir="" remoteHostId={null} partnerScope={rightCompanionSwitch}
      setAvailable={setRightSidebarAvailable} setSessionId={setRightSidebarSessionId} />
    <p className="text-12 text-[var(--text-secondary)]">隔离验收场景，非产品默认界面</p>
    <p>{({ first: '伙伴 A', pending: '伙伴 B · 正在核验，只读', remote: '远端伙伴 · 正在核验，只读', second: '伙伴 B', away: '离开聊天' })[stage]}</p>
    <button data-ui-page-control onClick={() => {
      if (rightCompanionSwitch) {
        const tab = addGlobalPluginTab('board', { ghost, view: 'main' });
        if (tab) setActiveGlobalTabId(tab.id);
        onToggleRightSidebar();
      } else {
        addGlobalPluginTab('board', { ghost, view: 'main' });
      }
    }}>打开全局页</button>
    <button data-ui-page-control onClick={() => setStage('pending')}>切换伙伴</button>
    <button data-ui-page-control onClick={() => setStage('remote')}>切换远端伙伴</button>
    <button data-ui-page-control onClick={() => setStage('second')}>完成核验</button>
    <button data-ui-page-control onClick={() => setStage('away')}>离开对话</button>
  </div>;
}

function Scene() {
  const tabs = useGlobalTabs();
  const { setRightSidebarAvailable, setRightSidebarSessionId } = useOutletContext<{
    setRightSidebarAvailable: (available: boolean) => void;
    setRightSidebarSessionId: (id: string | null) => void;
  }>();
  useEffect(() => {
    if (ctx.case !== 'task') return;
    setRightSidebarSessionId('fixture');
    setRightSidebarAvailable(true);
    return () => { setRightSidebarSessionId(null); setRightSidebarAvailable(false); };
  }, [setRightSidebarAvailable, setRightSidebarSessionId]);
  return <div className="p-6">
      <p className="text-12 text-[var(--text-secondary)]">隔离验收场景，非产品默认界面</p>
      <button data-ui-page-control onClick={() => { void openPluginUiView('board', 'board', null); }}>打开全局页</button>
      <button data-ui-page-control onClick={() => tabs.forEach(tab => removeGlobalTab(tab.id))}>关闭全局页</button>
  </div>;
}

const noopSubscription = () => () => {};
const companionSwitch = ctx.case === 'companion-switch' || rightCompanionSwitch;
void mountPage({ route: companionSwitch ? '/bots/a/session/first' : ctx.case === 'task' ? '/cc-agent/fixture' : '/plugins', host: {
  ghosts: { listSync: () => ({ ghosts: [ghost] }), onChanged: noopSubscription,
    onRetirementOpen: noopSubscription },
  layout: { getStateSync: () => ({ layout }), onChanged: listener => {
    layoutListeners.add(listener);
    return () => layoutListeners.delete(listener);
  }, set: async next => {
    layout = next;
    layoutListeners.forEach(listener => listener({ layout }));
  } },
  rightSidebarWindow: { getState: async () => ({ detached: false, open: false }),
    sendCommand: async () => 'attached',
    onStateChanged: noopSubscription, setContext: async () => {}, onCommand: noopSubscription,
    onTabHandoff: noopSubscription },
  sidebarTabWindow: { getState: async () => ({}), onStateChanged: noopSubscription },
  agentIsland: {}, takePendingDeepLink: async () => null,
  onNotificationFocusSession: noopSubscription, onDeepLinkNavigate: noopSubscription,
  onApplicationMenuCommand: noopSubscription,
}, render: () => <Routes><Route element={<MainLayout />}><Route path="*" element={companionSwitch ? <CompanionSwitch /> : <Scene />} /></Route></Routes> });
