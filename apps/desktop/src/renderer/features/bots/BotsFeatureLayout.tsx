import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { lazy, Suspense, useContext, useEffect, useRef } from 'react';
import { MainViewHistoryContext } from '@/contexts/MainViewHistoryContext';
import { Outlet, useOutletContext, useParams, useLocation, useNavigate } from 'react-router-dom';

import { GroupMaskProvider } from './GroupMaskProvider';
import { loadBotGroupSettingsDrawer, loadBotSettingsDrawer } from './botRoutePreload';
import { BOT_GROUP_SETTINGS_PARAM } from './botGroupPresentation';
import { useBotProfiles } from './botStore';
import { useBotGroupSummary } from './botGroupStore';

const LazyBotSettingsDrawer = lazy(() =>
  loadBotSettingsDrawer().then(({ BotSettingsDrawer }) => ({ default: BotSettingsDrawer })),
);
const LazyBotGroupSettingsDrawer = lazy(() =>
  loadBotGroupSettingsDrawer().then(({ BotGroupSettingsDrawer }) => ({
    default: BotGroupSettingsDrawer,
  })),
);

/**
 * 外层任务布局统一注册侧栏；只有活动伙伴面板拥有窗口的设置抽屉。
 * 抽屉本身与设置子页不进入首次点入伙伴的代码闭包，仅在 URL 打开对应参数时按需挂载。
 */
export function BotsFeatureLayout() {
  const focused = useSplitPaneFocus();
  const history = useContext(MainViewHistoryContext);
  const { botId, deviceId, groupId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const bots = useBotProfiles();
  const selectedGroup = useBotGroupSummary(groupId ?? null);
  const previousGroup = useRef(selectedGroup);
  useEffect(() => {
    const previous = previousGroup.current;
    previousGroup.current = selectedGroup;
    // Both archive entry points refresh this summary. Only clear a group that
    // became archived while selected; opening archived history stays supported.
    if (selectedGroup?.archived && previous?.id === selectedGroup.id && !previous.archived) {
      navigate('/bots/list', { replace: true });
    }
  }, [selectedGroup, navigate]);
  useEffect(() => {
    if (!focused || !history || deviceId || !botId || history.current.ignoredLocationKey === location.key) return;
    const bot = bots.find(candidate => candidate.id === botId);
    if (bot && bot.status !== 'archived' && bot.status !== 'deleting') {
      history.current.lastBotId = bot.id;
    }
  }, [focused, history, botId, deviceId, bots, location.key]);
  const shellContext = useOutletContext<{
    sidebarWidth?: number;
    rightSidebarCollapsed?: boolean;
    onToggleRightSidebar?: () => void;
    rightSidebarSide?: 'left' | 'right';
    setRightSidebarAvailable?: (available: boolean) => void;
    setRightSidebarSessionId?: (
      sessionId: string | null,
      opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean },
    ) => void;
    setRightSidebarWorkdir?: (
      workdir: string,
      remoteHostId?: string | null,
      deviceLinkDeviceId?: string | null,
    ) => void;
  } | null>();
  const searchParams = new URLSearchParams(location.search);
  const botSettingsOpen = searchParams.get('settings') === '1';
  const groupSettingsOpen = Boolean(groupId) && searchParams.get(BOT_GROUP_SETTINGS_PARAM) === '1';
  const content = (
    <>
      <Outlet context={shellContext} />
      {focused && botSettingsOpen ? (
        <Suspense fallback={null}>
          <LazyBotSettingsDrawer />
        </Suspense>
      ) : null}
      {focused && groupSettingsOpen ? (
        <Suspense fallback={null}>
          <LazyBotGroupSettingsDrawer />
        </Suspense>
      ) : null}
    </>
  );
  return groupId && searchParams.get('conversationKind') !== 'direct'
    ? <GroupMaskProvider groupId={groupId}>{content}</GroupMaskProvider> : content;
}
