/**
 * Shared arrival polling and origin-route guard for companion hand-over flows
 * (BotHomeComputerSetting, CloudCompanionOfflineView, CompanionShadowBanner, CompanionProfileRepairDialog).
 */
import { createContext, useContext } from 'react';
import * as ReactRouterDom from 'react-router-dom';

import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import { ensureBotProfilesLoaded } from './botStore';
import { getCompanionCloudSnapshot, refreshCompanionCloud } from './companionCloudStore';

/** How long a companion moved here from its online home may take to be built on this computer. */
const ARRIVAL_TIMEOUT_MS = 2 * 60_000;
const ARRIVAL_POLL_MS = 1_500;

const EMPTY_DATA_ROUTER_CONTEXT = createContext<{ router?: { state?: { location?: { pathname?: string } } } } | null>(null);
const EMPTY_NAVIGATION_CONTEXT = createContext<{ navigator?: { location?: { pathname?: string } } } | null>(null);

function optionalRouterContext<T>(key: 'UNSAFE_DataRouterContext' | 'UNSAFE_NavigationContext', fallback: React.Context<T>): React.Context<T> {
  try {
    if (!Object.prototype.hasOwnProperty.call(ReactRouterDom, key)) return fallback;
    const value = (ReactRouterDom as unknown as Record<string, React.Context<T> | undefined>)[key];
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function currentWindowRoute(): string | null {
  if (typeof window === 'undefined') return null;
  const { hash, pathname } = window.location;
  if (hash.startsWith('#/')) return hash.slice(1).split(/[?#]/)[0] || '/';
  return pathname || '/';
}

/**
 * Snapshot the live router pathname when a hand-over starts and recheck it when arrival completes.
 * Reads live router/history state rather than component mount state, so a hand-over that unmounts
 * `CloudCompanionOfflineView` on the same route still finishes navigation, while switching to another
 * companion or task cancels the late redirect.
 */
export function useCompanionOriginRoute(): () => () => boolean {
  const dataRouter = useContext(optionalRouterContext('UNSAFE_DataRouterContext', EMPTY_DATA_ROUTER_CONTEXT));
  const navigation = useContext(optionalRouterContext('UNSAFE_NavigationContext', EMPTY_NAVIGATION_CONTEXT));
  const readRoute = () =>
    dataRouter?.router?.state?.location?.pathname
    ?? navigation?.navigator?.location?.pathname
    ?? currentWindowRoute();
  return () => {
    const origin = readRoute();
    return () => readRoute() === origin;
  };
}

/** This computer runs the companion now: home here, the local copy built and no longer demoted. */
export function companionArrivedHere(cloud: CompanionCloudSnapshot, botId: string, localBotIds: readonly string[]): boolean {
  if (!cloud.enabled || !cloud.selfDeviceId || cloud.demotedBotIds.includes(botId)) return false;
  const actor = cloud.actors.find((candidate) => candidate.externalId === botId);
  return actor?.homeDeviceId === cloud.selfDeviceId && localBotIds.includes(botId);
}

/** Wait until the automatic take-over here finished (or time out). */
export async function waitForArrival(
  botId: string,
  isCurrent: () => boolean,
): Promise<boolean | NonNullable<CompanionCloudSnapshot['actors'][number]['profileFailure']>> {
  const deadline = Date.now() + ARRIVAL_TIMEOUT_MS;
  while (isCurrent() && Date.now() < deadline) {
    const profiles = await ensureBotProfilesLoaded(true).catch(() => []);
    const local = profiles.filter((profile) => profile.status === 'active').map((profile) => profile.id);
    const cloud = getCompanionCloudSnapshot();
    const failure = cloud.actors.find(actor => actor.externalId === botId)?.profileFailure;
    if (failure) return failure;
    if (companionArrivedHere(cloud, botId, local)) return true;
    refreshCompanionCloud();
    await new Promise((resolve) => setTimeout(resolve, ARRIVAL_POLL_MS));
  }
  return false;
}
