import { useEffect } from 'react';
import { Route, Routes, useOutletContext } from 'react-router-dom';
import { mountPage, subscription } from '../../ui-page/harness';
import { MainLayout } from '../../../src/renderer/components/layout/MainLayout';
import { InvisibleWindowDragStrip } from '../../../src/renderer/components/layout/windowDrag';
import { createDefaultLayout } from '../../../src/shared/layoutTree';

const analyticsPayload = {
  privacyConsentAccepted: true,
  analyticsEnabled: true,
  analyticsEnabledCustomized: false,
  allowed: false,
  legalTermsUpdateRequired: false,
};

let layout = createDefaultLayout();
const layoutListeners = new Set<(state: { layout: typeof layout }) => void>();

/**
 * 复刻新建对话页的顶部:页面自带一条透明窗口拖拽条,覆盖内容区顶部 50px。
 *
 * MainLayout 的固定侧栏入口正好落在这条带子里(入口 top = --content-header-h + 4px,
 * 内容区顶 = --content-header-h)。Electron 的拖拽区按布局树先序上报、重叠处靠后者胜
 * (windowDrag.tsx),所以入口是否可点取决于**注册顺序**,而不是几何 —— 这个场景把两者
 * 摆在一起,让验收用例能直接断言顺序约束。
 */
function Scene() {
  const { setRightSidebarAvailable } = useOutletContext<{
    setRightSidebarAvailable: (available: boolean) => void;
  }>();
  useEffect(() => {
    setRightSidebarAvailable(true);
    return () => setRightSidebarAvailable(false);
  }, [setRightSidebarAvailable]);
  return (
    <div
      data-testid="scene-shell"
      className="relative flex h-full w-full items-center justify-center overflow-x-hidden overflow-y-auto px-3 py-8"
    >
      <InvisibleWindowDragStrip />
      <p className="text-12 text-[var(--text-secondary)]">隔离验收场景，非产品默认界面</p>
    </div>
  );
}

const noopSubscription = () => () => {};
void mountPage({ route: '/cc-agent/fixture', host: {
  getAnalyticsSettings: async () => analyticsPayload,
  onAnalyticsSettingsChange: subscription('analyticsSettingsChange'),
  acceptLegalTermsUpdate: async () => analyticsPayload,
  acceptPrivacyConsent: async () => analyticsPayload,
  ghosts: { listSync: () => ({ ghosts: [] }), onChanged: noopSubscription,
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
}, render: () => <Routes><Route element={<MainLayout />}><Route path="*" element={<Scene />} /></Route></Routes> });
