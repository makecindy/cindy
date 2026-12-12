import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react';
import { MainViewHistoryContext } from '@/contexts/MainViewHistoryContext';
import { Outlet, useOutletContext, useParams, useLocation, useNavigate } from 'react-router-dom';

import { BotGroupRouteDetailContext, type BotGroupRouteDetail } from './botGroupRouteDetail';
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

export function BotsFeatureLayout() {
  const focused = useSplitPaneFocus();
  const history = useContext(MainViewHistoryContext);
  const { botId, deviceId, groupId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const bots = useBotProfiles();
  const selectedGroup = useBotGroupSummary(groupId ?? null);
  const [detail, setDetail] = useState<BotGroupRouteDetail | null>(null);
  const showingDetail = detail !== null && detail.group.id === groupId;
  const confirmed = showingDetail && detail.confirmed;
  const displayedGroup = showingDetail ? detail.group : selectedGroup;
  const previousGroup = useRef({ group: displayedGroup, confirmed });
  useEffect(() => {
    const previous = previousGroup.current;
    previousGroup.current = { group: displayedGroup, confirmed };
    if (displayedGroup?.archived && previous.group?.id === displayedGroup.id && !previous.group.archived
      && previous.confirmed) {
      navigate('/bots/list', { replace: true });
    }
  }, [displayedGroup, confirmed, navigate]);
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
      opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean; subagentsAvailable?: boolean; partnerScope?: boolean },
    ) => void;
    setRightSidebarWorkdir?: (
      workdir: string,
      remoteHostId?: string | null,
      deviceLinkDeviceId?: string | null,
    ) => void;
  } | null>();
  const searchParams = new URLSearchParams(location.search);
  const [botSettingsVisited, setBotSettingsVisited] = useState(false);
  const [groupSettingsVisited, setGroupSettingsVisited] = useState(false);
  if (focused && !botSettingsVisited && searchParams.get('settings') === '1') {
    setBotSettingsVisited(true);
  }
  if (focused && !groupSettingsVisited && groupId && searchParams.get(BOT_GROUP_SETTINGS_PARAM) === '1') {
    setGroupSettingsVisited(true);
  }
  const content = (
    <BotGroupRouteDetailContext.Provider value={setDetail}>
      <Outlet context={shellContext} />
      {focused && botSettingsVisited ? (
        <Suspense fallback={null}>
          <LazyBotSettingsDrawer />
        </Suspense>
      ) : null}
      {focused && groupId && groupSettingsVisited ? (
        <Suspense fallback={null}>
          <LazyBotGroupSettingsDrawer detail={showingDetail ? detail.group : null} />
        </Suspense>
      ) : null}
    </BotGroupRouteDetailContext.Provider>
  );
  return groupId && searchParams.get('conversationKind') !== 'direct'
    ? <GroupMaskProvider groupId={groupId}>{content}</GroupMaskProvider> : content;
}
