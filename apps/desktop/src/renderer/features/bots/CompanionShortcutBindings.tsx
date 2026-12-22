import { useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { companionIdFromShortcut, companionShortcutId, isCompanionShortcutId } from '../../../shared/appShortcuts';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { getAppShortcutOverrides, subscribeAppShortcuts } from '@/lib/appShortcutStore';
import { companionShortcutRoute } from './botNavigation';
import { getBotProfiles } from './botStore';
import { withoutShadowedBots } from './companionCloudPresentation';
import { getCompanionCloudSnapshot } from './companionCloudStore';

function CompanionShortcutBinding({ botId }: { botId: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  useAppShortcut(companionShortcutId(botId), () => {
    const profiles = withoutShadowedBots(getBotProfiles(), getCompanionCloudSnapshot());
    const route = companionShortcutRoute(profiles, botId);
    if (!route) return false;
    navigate(route.to, {
      state: route.state,
      replace: location.pathname === route.to,
    });
    return true;
  });
  return null;
}

function boundCompanions(): string {
  const overrides = getAppShortcutOverrides();
  return JSON.stringify(Object.keys(overrides).filter(isCompanionShortcutId)
    .filter(id => overrides[id]).map(companionIdFromShortcut));
}

export function CompanionShortcutBindings() {
  const snapshot = useSyncExternalStore(subscribeAppShortcuts, boundCompanions);
  const ids: string[] = JSON.parse(snapshot);
  return <>{ids.map(id => <CompanionShortcutBinding key={id} botId={id} />)}</>;
}
