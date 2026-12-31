import { useCallback, useEffect, type MutableRefObject } from 'react';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { getHomeDeviceDirectoryScopeKey } from './homeDeviceDirectoryScope';
import { getMobileAgentNetPreferences } from '@/device-link/agentNetPreferences';
import { canBrowseMobileHomeDevice, type MobileHomePresentation } from './mobileHome';
import { clearHomeDeviceSelection, readHomeViewPreferences } from './homeViewPreferenceStore';
import { useRetainedHomeState, type HomeViewSession } from './homeViewSession';

export const HOME_SELECTED_DEVICE_DIRECTORY_KEY = 'selectedDeviceDirectory';

export function useHomeDeviceSelectionSync(input: {
  viewSession: HomeViewSession;
  preferenceOwnerRef: MutableRefObject<string>;
  homeAuthOwner: MobileAuthOwnerGeneration;
  homeCacheUserId: string;
  homeAccountGenerationRef: MutableRefObject<number>;
  homeRelayRouteGeneration: number;
  homeDeviceDirectoryScopeKey: string;
  homeViewPreferencesHydrated: boolean;
  homeDeviceDeletions: ReadonlyMap<string, symbol>;
  restoredSelectionUnvalidatedRef: MutableRefObject<boolean>;
}) {
  const {
    viewSession,
    preferenceOwnerRef,
    homeAuthOwner,
    homeCacheUserId,
    homeAccountGenerationRef,
    homeRelayRouteGeneration,
    homeDeviceDirectoryScopeKey,
    homeViewPreferencesHydrated,
    homeDeviceDeletions,
    restoredSelectionUnvalidatedRef,
  } = input;

  const [storedSelectedDeviceId, setSelectedDeviceId] = useRetainedHomeState<string | null>(
    viewSession,
    'selectedDeviceId',
    null,
  );
  const [storedSelectedDeviceDirectory, setSelectedDeviceDirectory] = useRetainedHomeState<string | null>(
    viewSession,
    HOME_SELECTED_DEVICE_DIRECTORY_KEY,
    null,
  );
  const [restoredDeviceName, setRestoredDeviceName] = useRetainedHomeState<string | null>(
    viewSession,
    'restoredDeviceName',
    null,
  );
  const writeSeqRef = viewSession.read('selectedDeviceWriteSeqRef', () => ({ current: 0 }));

  const selectedDeviceScopeMismatch = storedSelectedDeviceDirectory !== homeDeviceDirectoryScopeKey;
  const selectedDeviceDeleted = storedSelectedDeviceId !== null && homeDeviceDeletions.has(storedSelectedDeviceId);
  const selectedDeviceId = selectedDeviceDeleted || selectedDeviceScopeMismatch ? null : storedSelectedDeviceId;

  const selectDevice = useCallback((deviceId: string | null) => {
    writeSeqRef.current += 1;
    restoredSelectionUnvalidatedRef.current = false;
    setSelectedDeviceDirectory(getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey));
    setSelectedDeviceId(deviceId);
    setRestoredDeviceName(null);
  }, [restoredSelectionUnvalidatedRef, setRestoredDeviceName, setSelectedDeviceDirectory, setSelectedDeviceId, writeSeqRef]);

  const clearSelectedDeviceMemory = useCallback(() => {
    writeSeqRef.current += 1;
    setSelectedDeviceId(null);
    setRestoredDeviceName(null);
  }, [setRestoredDeviceName, setSelectedDeviceId, writeSeqRef]);

  const applyInitialSelectedDevice = useCallback((
    selectedDevice: { deviceId: string; name: string } | null,
    expected: {
      relayRouteGeneration: number;
      directoryScopeKey: string;
      writeSeq: number;
    },
  ) => {
    if (homeAuthOwner.accountId !== homeCacheUserId || !isMobileAuthOwnerCurrent(homeAuthOwner)) return;
    if (getSelfHostedRelayRouteGeneration() !== expected.relayRouteGeneration) return;
    if (getHomeDeviceDirectoryScopeKey(homeAuthOwner.accountKey) !== expected.directoryScopeKey) return;
    if (writeSeqRef.current !== expected.writeSeq) return;
    if (viewSession.read<string | null>(HOME_SELECTED_DEVICE_DIRECTORY_KEY, null) !== null) return;
    setSelectedDeviceDirectory(expected.directoryScopeKey);
    if (selectedDevice) {
      setSelectedDeviceId(selectedDevice.deviceId);
      setRestoredDeviceName(selectedDevice.name);
      restoredSelectionUnvalidatedRef.current = true;
    }
  }, [
    homeAuthOwner,
    homeCacheUserId,
    restoredSelectionUnvalidatedRef,
    setRestoredDeviceName,
    setSelectedDeviceDirectory,
    setSelectedDeviceId,
    viewSession,
    writeSeqRef,
  ]);

  useEffect(() => {
    if (!homeViewPreferencesHydrated) return;
    if (viewSession.read<string | null>(HOME_SELECTED_DEVICE_DIRECTORY_KEY, null) === homeDeviceDirectoryScopeKey) return;

    const expectedAccountGeneration = homeAccountGenerationRef.current;
    const expectedRelayRoute = homeRelayRouteGeneration;
    const expectedDirectoryScopeKey = homeDeviceDirectoryScopeKey;
    const expectedWriteSeq = writeSeqRef.current;
    let cancelled = false;

    setSelectedDeviceDirectory(null);
    setSelectedDeviceId(null);
    setRestoredDeviceName(null);
    restoredSelectionUnvalidatedRef.current = false;

    void readHomeViewPreferences(preferenceOwnerRef.current, homeAuthOwner.accountKey).then(
      (preferences) => {
        if (cancelled) return;
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (homeAuthOwner.accountId !== homeCacheUserId || !isMobileAuthOwnerCurrent(homeAuthOwner)) return;
        if (getSelfHostedRelayRouteGeneration() !== expectedRelayRoute) return;
        if (getHomeDeviceDirectoryScopeKey(homeAuthOwner.accountKey) !== expectedDirectoryScopeKey) return;
        if (writeSeqRef.current !== expectedWriteSeq) return;
        setSelectedDeviceDirectory(expectedDirectoryScopeKey);
        if (preferences.selectedDevice) {
          setSelectedDeviceId(preferences.selectedDevice.deviceId);
          setRestoredDeviceName(preferences.selectedDevice.name);
          restoredSelectionUnvalidatedRef.current = true;
        }
      },
      () => undefined,
    );

    return () => {
      cancelled = true;
    };
  }, [
    homeAccountGenerationRef,
    homeAuthOwner,
    homeCacheUserId,
    homeDeviceDirectoryScopeKey,
    homeRelayRouteGeneration,
    homeViewPreferencesHydrated,
    preferenceOwnerRef,
    restoredSelectionUnvalidatedRef,
    setRestoredDeviceName,
    setSelectedDeviceDirectory,
    setSelectedDeviceId,
    viewSession,
    writeSeqRef,
  ]);

  return {
    storedSelectedDeviceId,
    selectedDeviceId,
    selectedDeviceDeleted,
    selectedDeviceScopeMismatch,
    restoredDeviceName,
    selectedDeviceWriteSeqRef: writeSeqRef,
    selectDevice,
    clearSelectedDeviceMemory,
    applyInitialSelectedDevice,
  };
}

export function useHomeDeviceSelectionCleanup(input: {
  selection: ReturnType<typeof useHomeDeviceSelectionSync>;
  viewSession: HomeViewSession;
  homeAuthOwner: MobileAuthOwnerGeneration;
  homeCacheUserId: string;
  homeDeviceDirectoryScopeKey: string;
  home: MobileHomePresentation;
  initialHomeSettled: boolean;
  completeRosterRoute: number | null;
  listVisible: boolean;
  restoredSelectionUnvalidatedRef: MutableRefObject<boolean>;
}) {
  const {
    selection, viewSession, homeAuthOwner, homeCacheUserId, homeDeviceDirectoryScopeKey,
    home, initialHomeSettled, completeRosterRoute, listVisible, restoredSelectionUnvalidatedRef,
  } = input;
  const {
    storedSelectedDeviceId, selectedDeviceId, selectedDeviceDeleted, selectedDeviceScopeMismatch, clearSelectedDeviceMemory,
  } = selection;
  const selectionRelayRoute = getSelfHostedRelayRouteGeneration();
  const selectionAgentNetGeneration = getMobileAgentNetPreferences().generation;
  useEffect(() => {
    if (!storedSelectedDeviceId || selectedDeviceScopeMismatch || (!selectedDeviceDeleted && !initialHomeSettled)) return;
    if (viewSession.read<string | null>('selectedDeviceId', null) !== storedSelectedDeviceId) return;
    const isSelectionScopeCurrent = () => homeAuthOwner.accountId === homeCacheUserId
      && isMobileAuthOwnerCurrent(homeAuthOwner)
      && selectionRelayRoute === getSelfHostedRelayRouteGeneration()
      && selectionAgentNetGeneration === getMobileAgentNetPreferences().generation;
    if (!isSelectionScopeCurrent()) return;
    if (!selectedDeviceDeleted && (!listVisible || completeRosterRoute !== selectionRelayRoute)) return;
    const missing = selectedDeviceDeleted || home.selectedDeviceId === null;
    let restoredUnavailable = false;
    if (!missing && restoredSelectionUnvalidatedRef.current) {
      const filter = home.deviceFilters.find((item) => item.deviceId === selectedDeviceId);
      restoredUnavailable = !!filter && !canBrowseMobileHomeDevice(filter);
      restoredSelectionUnvalidatedRef.current = false;
    }
    if (!missing && !restoredUnavailable) return;
    clearSelectedDeviceMemory();
    if (!selectedDeviceDeleted) {
      void clearHomeDeviceSelection(homeAuthOwner.accountKey, storedSelectedDeviceId, isSelectionScopeCurrent, homeDeviceDirectoryScopeKey);
    }
  }, [clearSelectedDeviceMemory, completeRosterRoute, home.deviceFilters, home.selectedDeviceId, homeAuthOwner, homeCacheUserId, homeDeviceDirectoryScopeKey, initialHomeSettled,
    listVisible, restoredSelectionUnvalidatedRef, selectedDeviceDeleted, selectedDeviceId, selectedDeviceScopeMismatch, selectionAgentNetGeneration, selectionRelayRoute, storedSelectedDeviceId, viewSession]);
}
