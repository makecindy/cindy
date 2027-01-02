import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Trash2 } from 'lucide-react-native';
import { isSharedTaskPeer, type DeviceView } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getCachedDeviceDirectory } from '@/device-link/deviceDirectoryCache';
import { isMobilePlatform } from '@/device-link/devices';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  inferMcpDefaultsFromUrl,
  isValidMcpHeaderName,
  listRemoteMcpForDevice,
  rebindRemoteMcpEditor,
  reconcileUnknownRemoteMcpCreate,
  runRemoteMcpAction,
  type RemoteMcpCreateSubmission,
  type RemoteMcpDeviceSnapshot,
  type RemoteMcpEditDraft,
  type RemoteMcpEditorTarget,
  type RemoteMcpManagementAction,
  type RemoteMcpOperationFailureReason,
  type RemoteMcpServerSummary,
  type RemoteMcpTransport,
} from '@/settings/remoteMcpManagement';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { ActionInfoRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

function isDesktopCandidate(device: DeviceView): boolean {
  if (device.isSelf || isSharedTaskPeer(device.deviceId)) return false;
  if (device.deviceId.startsWith('cloud-device-')) return false;
  return !isMobilePlatform(device.platform);
}

export function mcpCandidateSignature(devices: DeviceView[]): string {
  return devices
    .map((device) => `${device.deviceId}:${device.online ? 1 : 0}:${device.remoteControlEnabled !== false ? 1 : 0}:${device.name}`)
    .join('|');
}

const MAX_MCP_CACHE_DEVICES = 32;
const MCP_RELOAD_DEBOUNCE_MS = 1600;

interface McpCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

const mcpSnapshotCache = new Map<string, RemoteMcpDeviceSnapshot>();

export function clearMcpSettingsCache(): void {
  mcpSnapshotCache.clear();
}

function captureMcpCacheScope(): McpCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isMcpCacheScopeCurrent(scope: McpCacheScope | null): scope is McpCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function mcpCacheKey(scope: McpCacheScope, accountGeneration: number, deviceId: string): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    accountGeneration,
    deviceId,
  ]);
}

function sanitizeMcpSnapshotForCache(snap: RemoteMcpDeviceSnapshot): RemoteMcpDeviceSnapshot {
  return {
    status: snap.status,
    ...(snap.runtimeKind ? { runtimeKind: snap.runtimeKind } : {}),
    ...(snap.errorCode ? { errorCode: snap.errorCode } : {}),
    servers: snap.servers.map((server) => ({
      itemId: server.itemId,
      serverId: server.serverId,
      name: server.name,
      url: server.url,
      transport: server.transport,
      hasToken: server.hasToken,
      headerNames: [...server.headerNames],
      actions: {},
    })),
  };
}

function readCachedMcpSnapshots(
  accountGeneration: number,
  devices: readonly DeviceView[],
): Record<string, RemoteMcpDeviceSnapshot> {
  const scope = captureMcpCacheScope();
  if (!scope) return {};
  const out: Record<string, RemoteMcpDeviceSnapshot> = {};
  for (const device of devices) {
    const key = mcpCacheKey(scope, accountGeneration, device.deviceId);
    const cached = mcpSnapshotCache.get(key);
    if (cached) {
      mcpSnapshotCache.delete(key);
      mcpSnapshotCache.set(key, cached);
      out[device.deviceId] = cached;
    }
  }
  return out;
}

function writeCachedMcpSnapshot(
  scope: McpCacheScope | null,
  accountGeneration: number,
  deviceId: string,
  snap: RemoteMcpDeviceSnapshot,
): void {
  if (!isMcpCacheScopeCurrent(scope) || !deviceId) return;
  const key = mcpCacheKey(scope, accountGeneration, deviceId);
  mcpSnapshotCache.delete(key);
  mcpSnapshotCache.set(key, sanitizeMcpSnapshotForCache(snap));
  while (mcpSnapshotCache.size > MAX_MCP_CACHE_DEVICES) {
    const oldest = mcpSnapshotCache.keys().next().value;
    if (oldest === undefined) return;
    mcpSnapshotCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearMcpSettingsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearMcpSettingsCache();
});

function outcomeMessage(
  reason: RemoteMcpOperationFailureReason,
  t: (key: string) => string,
): string {
  switch (reason) {
    case 'changed':
      return t('settings.mcp.errors.changed');
    case 'expired':
      return t('settings.mcp.errors.expired');
    case 'clear-credentials-first':
      return t('settings.mcp.errors.clearCredentialsFirst');
    case 'invalid-input':
      return t('settings.mcp.errors.invalidInput');
    case 'revoked':
      return t('settings.mcp.errors.revoked');
    case 'unsupported':
      return t('settings.mcp.errors.updateRequired');
    case 'unknown':
      return t('settings.mcp.errors.unknownOutcome');
    default:
      return t('settings.mcp.errors.actionFailed');
  }
}

export default function McpSettingsScreen() {
  const params = useLocalSearchParams<{ deviceId?: string | string[] }>();
  const focusedDeviceId = useMemo(() => {
    const raw = Array.isArray(params.deviceId) ? params.deviceId[0] : params.deviceId;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }, [params.deviceId]);

  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const sheetHeights = useMemo(
    () => computeContextSheetSnapHeights({
      safeAreaTopInset: safeAreaInsets.top,
      screenHeight: windowDimensions.height,
    }),
    [safeAreaInsets.top, windowDimensions.height],
  );
  const [sheetSnap, setSheetSnap] = useState<ContextSheetSnap>('half');
  const auth = useAuth();
  const { invoke, readDeviceList, status: linkStatus, presenceVersion } = useDeviceLink();

  const initialCachedDevices = useMemo(() => {
    const cached = getCachedDeviceDirectory();
    if (!cached) return [] as DeviceView[];
    return cached
      .filter(isDesktopCandidate)
      .filter((device) => !focusedDeviceId || device.deviceId === focusedDeviceId)
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [focusedDeviceId]);
  const [devices, setDevices] = useState<DeviceView[]>(() => initialCachedDevices);
  const [devicesLoading, setDevicesLoading] = useState(() => initialCachedDevices.length === 0);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, RemoteMcpDeviceSnapshot>>(() =>
    readCachedMcpSnapshots(auth.accountGeneration, initialCachedDevices),
  );
  const [loadingByDevice, setLoadingByDevice] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<RemoteMcpEditorTarget | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [transportInput, setTransportInput] = useState<RemoteMcpTransport>('http');
  const [transportTouched, setTransportTouched] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [headerNameInput, setHeaderNameInput] = useState('');
  const [headerValueInput, setHeaderValueInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);

  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const accountGenerationRef = useRef(auth.accountGeneration);
  const editorRef = useRef<RemoteMcpEditorTarget | null>(null);
  editorRef.current = editor;
  const devicesRef = useRef<DeviceView[]>(devices);
  devicesRef.current = devices;
  const snapshotsRef = useRef<Record<string, RemoteMcpDeviceSnapshot>>({});
  snapshotsRef.current = snapshots;
  const editDraftRef = useRef<RemoteMcpEditDraft>({ name: '', url: '', transport: 'http' });
  editDraftRef.current = { name: nameInput, url: urlInput, transport: transportInput };
  const pendingReloadRef = useRef(false);
  const mcpCandidateSignatureRef = useRef<string | null>(null);
  const directoryRequestSeqRef = useRef(0);
  const appliedDirectorySeqRef = useRef(0);
  const settledDirectorySeqRef = useRef(0);
  const directoryEpochRef = useRef(0);
  const pendingReloadFreshRef = useRef(false);
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      if (reloadTimerRef.current !== null) {
        clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, []);

  const resetEditorDrafts = useCallback(() => {
    editorRef.current = null;
    setEditor(null);
    setEditorError(null);
    setUrlInput('');
    setNameInput('');
    setNameTouched(false);
    setTransportInput('http');
    setTransportTouched(false);
    setTokenInput('');
    setHeaderNameInput('');
    setHeaderValueInput('');
    setSubmitting(false);
  }, []);

  const loadDeviceSnapshot = useCallback(async (
    deviceId: string,
    gen: number,
  ): Promise<RemoteMcpDeviceSnapshot | null> => {
    const cacheScope = captureMcpCacheScope();
    const accountGenAtStart = auth.accountGeneration;
    const scopeGuard = () => {
      if (!mountedRef.current || generationRef.current !== gen) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
    };
    setLoadingByDevice((prev) => ({ ...prev, [deviceId]: true }));
    try {
      const snap = await listRemoteMcpForDevice(invoke, deviceId, { preSend: scopeGuard });
      if (!mountedRef.current || generationRef.current !== gen) return null;
      if (snap.status === 'unavailable') mcpCandidateSignatureRef.current = null;
      writeCachedMcpSnapshot(cacheScope, accountGenAtStart, deviceId, snap);
      setSnapshots((prev) => ({ ...prev, [deviceId]: snap }));
      return snap;
    } finally {
      if (mountedRef.current && generationRef.current === gen) {
        setLoadingByDevice((prev) => ({ ...prev, [deviceId]: false }));
      }
    }
  }, [auth.accountGeneration, invoke]);

  const loadAll = useCallback(async (fresh = false) => {
    let gen = generationRef.current;
    const epochAtStart = directoryEpochRef.current;
    const requestSeq = ++directoryRequestSeqRef.current;
    const mustLoad = fresh || mcpCandidateSignatureRef.current === null;
    if (mustLoad) {
      if (devicesRef.current.length === 0) setDevicesLoading(true);
      setDevicesError(null);
    }
    try {
      const res = await readDeviceList({ fresh });
      if (!mountedRef.current || directoryEpochRef.current !== epochAtStart) return;
      if (appliedDirectorySeqRef.current > requestSeq) return;
      const candidates = res.devices
        .filter(isDesktopCandidate)
        .filter((device) => !focusedDeviceId || device.deviceId === focusedDeviceId)
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
      const signature = mcpCandidateSignature(candidates);
      if (!fresh && signature === mcpCandidateSignatureRef.current) {
        settledDirectorySeqRef.current = Math.max(settledDirectorySeqRef.current, requestSeq);
        return;
      }
      if (editorRef.current !== null) {
        pendingReloadRef.current = true;
        if (fresh) pendingReloadFreshRef.current = true;
        return;
      }
      gen = ++generationRef.current;
      appliedDirectorySeqRef.current = requestSeq;
      settledDirectorySeqRef.current = requestSeq;
      mcpCandidateSignatureRef.current = signature;
      setDevicesError(null);
      setDevices(candidates);
      setSnapshots((prev) => {
        const cached = readCachedMcpSnapshots(auth.accountGeneration, candidates);
        if (Object.keys(cached).length === 0) return prev;
        return { ...cached, ...prev };
      });
      setDevicesLoading(false);
      const online = candidates.filter((device) => device.online && device.remoteControlEnabled !== false);
      await Promise.all(online.map((device) => loadDeviceSnapshot(device.deviceId, gen)));
    } catch {
      if (!mountedRef.current || generationRef.current !== gen || settledDirectorySeqRef.current > requestSeq) return;
      mcpCandidateSignatureRef.current = null;
      setDevicesError(t('settings.mcp.errors.loadDevicesFailed'));
      setDevicesLoading(false);
    }
  }, [auth.accountGeneration, focusedDeviceId, loadDeviceSnapshot, readDeviceList, t]);

  useEffect(() => {
    const accountChanged = accountGenerationRef.current !== auth.accountGeneration;
    if (accountChanged) {
      accountGenerationRef.current = auth.accountGeneration;
      generationRef.current += 1;
      directoryEpochRef.current += 1;
      pendingReloadRef.current = false;
      pendingReloadFreshRef.current = false;
      if (reloadTimerRef.current !== null) {
        clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
      mcpCandidateSignatureRef.current = null;
      setDevices([]);
      setDevicesError(null);
      setSnapshots({});
      setLoadingByDevice({});
      setBannerMessage(null);
      resetEditorDrafts();
      editorRef.current = null;
      void loadAll(false);
      return;
    }
    if (editorRef.current !== null) {
      pendingReloadRef.current = true;
      return;
    }
    pendingReloadRef.current = false;
    if (mcpCandidateSignatureRef.current === null) {
      void loadAll(false);
      return;
    }
    if (reloadTimerRef.current !== null) clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = setTimeout(() => {
      reloadTimerRef.current = null;
      if (editorRef.current !== null) {
        pendingReloadRef.current = true;
        return;
      }
      void loadAll(false);
    }, MCP_RELOAD_DEBOUNCE_MS);
  }, [auth.accountGeneration, linkStatus, presenceVersion, loadAll, resetEditorDrafts]);

  useEffect(() => {
    if (editor === null && pendingReloadRef.current) {
      pendingReloadRef.current = false;
      const fresh = pendingReloadFreshRef.current;
      pendingReloadFreshRef.current = false;
      void loadAll(fresh);
    }
  }, [editor, loadAll]);

  const closeEditor = useCallback(() => {
    if (submitting) return;
    resetEditorDrafts();
  }, [resetEditorDrafts, submitting]);

  const openCreateEditor = useCallback((device: DeviceView, action: RemoteMcpManagementAction) => {
    setUrlInput('');
    setNameInput('');
    setNameTouched(false);
    setTransportInput('http');
    setTransportTouched(false);
    setEditorError(null);
    setBannerMessage(null);
    setEditor({ kind: 'create', deviceId: device.deviceId, deviceName: device.name, action });
  }, []);

  const openManageSheet = useCallback((device: DeviceView, server: RemoteMcpServerSummary) => {
    setEditorError(null);
    setBannerMessage(null);
    setEditor({ kind: 'manage', deviceId: device.deviceId, deviceName: device.name, server });
  }, []);

  const openEditEditor = useCallback((deviceId: string, deviceName: string, server: RemoteMcpServerSummary) => {
    if (!server.actions.edit) return;
    setUrlInput(server.url);
    setNameInput(server.name);
    setNameTouched(true);
    setTransportInput(server.transport);
    setTransportTouched(true);
    setEditorError(null);
    setEditor({
      kind: 'edit',
      deviceId,
      deviceName,
      server,
      baseDraft: { name: server.name, url: server.url, transport: server.transport },
      action: server.actions.edit,
    });
  }, []);

  const openTokenEditor = useCallback((deviceId: string, deviceName: string, server: RemoteMcpServerSummary) => {
    if (!server.actions.setToken) return;
    setTokenInput('');
    setEditorError(null);
    setEditor({ kind: 'token', deviceId, deviceName, server, action: server.actions.setToken });
  }, []);

  const openHeaderEditor = useCallback((deviceId: string, deviceName: string, server: RemoteMcpServerSummary) => {
    if (!server.actions.setHeader) return;
    setHeaderNameInput('');
    setHeaderValueInput('');
    setEditorError(null);
    setEditor({ kind: 'header', deviceId, deviceName, server, action: server.actions.setHeader });
  }, []);

  const handleUrlChange = useCallback((next: string) => {
    setUrlInput(next);
    const inferred = inferMcpDefaultsFromUrl(next);
    if (inferred.valid) {
      if (!nameTouched && inferred.suggestedName) {
        setNameInput(inferred.suggestedName);
      }
      if (!transportTouched) {
        setTransportInput(inferred.suggestedTransport);
      }
    }
  }, [nameTouched, transportTouched]);

  const refreshEditorTicket = useCallback(async (deviceId: string) => {
    const gen = generationRef.current;
    setSubmitting(true);
    setEditorError(null);
    try {
      const freshSnap = await loadDeviceSnapshot(deviceId, gen);
      if (!mountedRef.current || generationRef.current !== gen || !freshSnap) return;
      const activeEditor = editorRef.current;
      if (!activeEditor || activeEditor.deviceId !== deviceId) return;
      const rebound = rebindRemoteMcpEditor(activeEditor, freshSnap, {
        editDraft: editDraftRef.current,
      });
      if (rebound.status === 'rebound') {
        if (rebound.mergedEditDraft) {
          setNameInput(rebound.mergedEditDraft.name);
          setUrlInput(rebound.mergedEditDraft.url);
          setTransportInput(rebound.mergedEditDraft.transport);
        }
        editorRef.current = rebound.editor;
        setEditor(rebound.editor);
        const hasConflicts = rebound.editor.kind === 'edit' && (rebound.editor.conflictingFields?.length ?? 0) > 0;
        setEditorError(hasConflicts ? t('settings.mcp.errors.changed') : t('settings.mcp.errors.expired'));
      } else if (rebound.status === 'retry-refresh') {
        editorRef.current = rebound.editor;
        setEditor(rebound.editor);
        setEditorError(t('settings.mcp.errors.actionFailed'));
      } else {
        resetEditorDrafts();
        setBannerMessage(outcomeMessage(rebound.reason, t));
      }
    } finally {
      if (mountedRef.current && generationRef.current === gen) setSubmitting(false);
    }
  }, [loadDeviceSnapshot, resetEditorDrafts, t]);

  const executeMutation = useCallback(async (
    deviceId: string,
    actionId: string,
    values: Record<string, string>,
    successKey: string,
  ) => {
    const gen = generationRef.current;
    const priorEditor = editorRef.current;
    const baselineServerIds = new Set(
      (snapshotsRef.current[deviceId]?.servers ?? []).map((item) => item.serverId),
    );
    const createSubmission: RemoteMcpCreateSubmission | null = priorEditor?.kind === 'create'
      ? {
        name: values.name ?? '',
        url: values.url ?? '',
        transport: values.transport === 'sse' ? 'sse' : 'http',
      }
      : null;
    setSubmitting(true);
    setEditorError(null);
    try {
      const outcome = await runRemoteMcpAction(invoke, deviceId, actionId, values, {
        preSend: () => {
          if (!mountedRef.current || generationRef.current !== gen) {
            throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
          }
        },
      });
      if (!mountedRef.current || generationRef.current !== gen) return;
      if (outcome.ok) {
        resetEditorDrafts();
        setBannerMessage(t(successKey));
        await loadDeviceSnapshot(deviceId, gen);
        return;
      }
      const message = outcomeMessage(outcome.reason, t);
      if (outcome.reason === 'revoked' || outcome.reason === 'unsupported') {
        resetEditorDrafts();
        setBannerMessage(message);
        await loadDeviceSnapshot(deviceId, gen);
        return;
      }
      const freshSnap = await loadDeviceSnapshot(deviceId, gen);
      if (!mountedRef.current || generationRef.current !== gen) return;
      const activeEditor = editorRef.current;
      if (!activeEditor || activeEditor.deviceId !== deviceId) {
        setBannerMessage(message);
        return;
      }
      if (!freshSnap) {
        return;
      }
      if (activeEditor.kind === 'create' && outcome.reason === 'unknown') {
        if (
          createSubmission
          && reconcileUnknownRemoteMcpCreate(freshSnap, baselineServerIds, createSubmission) === 'created'
        ) {
          resetEditorDrafts();
          setBannerMessage(t(successKey));
          return;
        }
        const lockedEditor: RemoteMcpEditorTarget = {
          ...activeEditor,
          action: null,
          createUnconfirmed: true,
        };
        editorRef.current = lockedEditor;
        setEditor(lockedEditor);
        setEditorError(message);
        return;
      }
      const rebound = rebindRemoteMcpEditor(activeEditor, freshSnap, {
        editDraft: editDraftRef.current,
      });
      if (rebound.status === 'rebound' || rebound.status === 'retry-refresh') {
        if (rebound.status === 'rebound' && rebound.mergedEditDraft) {
          setNameInput(rebound.mergedEditDraft.name);
          setUrlInput(rebound.mergedEditDraft.url);
          setTransportInput(rebound.mergedEditDraft.transport);
        }
        editorRef.current = rebound.editor;
        setEditor(rebound.editor);
        const hasConflicts = rebound.status === 'rebound'
          && rebound.editor.kind === 'edit'
          && (rebound.editor.conflictingFields?.length ?? 0) > 0;
        setEditorError(hasConflicts ? t('settings.mcp.errors.changed') : message);
      } else {
        resetEditorDrafts();
        setBannerMessage(
          rebound.reason === 'changed' && outcome.reason === 'unknown'
            ? message
            : outcomeMessage(rebound.reason, t),
        );
      }
    } finally {
      if (mountedRef.current && generationRef.current === gen) setSubmitting(false);
    }
  }, [invoke, loadDeviceSnapshot, resetEditorDrafts, t]);

  const handleSubmitEditor = useCallback(() => {
    if (!editor || submitting) return;
    if (editor.kind === 'create' && editor.createUnconfirmed) return;
    if (editor.kind !== 'manage' && editor.action === null) {
      void refreshEditorTicket(editor.deviceId);
      return;
    }
    if (editor.kind === 'create') {
      const action = editor.action;
      if (!action) return;
      const inferred = inferMcpDefaultsFromUrl(urlInput);
      const trimmedName = nameInput.trim();
      if (!inferred.valid) {
        setEditorError(t('settings.mcp.errors.invalidUrl'));
        return;
      }
      if (!trimmedName) {
        setEditorError(t('settings.mcp.errors.nameRequired'));
        return;
      }
      void executeMutation(
        editor.deviceId,
        action.id,
        { name: trimmedName, url: inferred.normalizedUrl, transport: transportInput },
        'settings.mcp.feedback.added',
      );
      return;
    }
    if (editor.kind === 'edit') {
      const action = editor.action;
      if (!action) return;
      const trimmedName = nameInput.trim();
      const trimmedUrl = urlInput.trim();
      if (!trimmedName) {
        setEditorError(t('settings.mcp.errors.nameRequired'));
        return;
      }
      if (trimmedUrl) {
        const inferred = inferMcpDefaultsFromUrl(trimmedUrl);
        if (!inferred.valid) {
          setEditorError(t('settings.mcp.errors.invalidUrl'));
          return;
        }
      }
      const payload: Record<string, string> = {
        name: trimmedName,
        transport: transportInput,
        ...(trimmedUrl ? { url: trimmedUrl } : {}),
      };
      const urlChanging = trimmedUrl.length > 0 && trimmedUrl !== editor.server.url;
      if (urlChanging && (editor.server.hasToken || editor.server.headerNames.length > 0)) {
        setEditorError(t('settings.mcp.errors.clearCredentialsFirst'));
        return;
      }
      const currentDraft: RemoteMcpEditDraft = {
        name: trimmedName,
        url: trimmedUrl,
        transport: transportInput,
      };
      const activeConflicts = (editor.conflictingFields ?? []).filter(
        (field) => currentDraft[field] !== editor.baseDraft[field],
      );
      if (activeConflicts.length > 0 || urlChanging) {
        const expectedGen = generationRef.current;
        const confirmTitle = urlChanging
          ? t('settings.mcp.confirm.endpointChangeTitle')
          : t('settings.mcp.editor.editTitle');
        const confirmBody = activeConflicts.length > 0 && urlChanging
          ? `${t('settings.mcp.errors.changed')}\n\n${t('settings.mcp.confirm.endpointChangeBody')}`
          : activeConflicts.length > 0
            ? t('settings.mcp.errors.changed')
            : t('settings.mcp.confirm.endpointChangeBody');
        Alert.alert(
          confirmTitle,
          confirmBody,
          [
            { text: t('shared.cancel'), style: 'cancel' },
            {
              text: t('settings.mcp.actions.save'),
              onPress: () => {
                if (generationRef.current !== expectedGen) return;
                void executeMutation(editor.deviceId, action.id, payload, 'settings.mcp.feedback.saved');
              },
            },
          ],
        );
        return;
      }
      void executeMutation(editor.deviceId, action.id, payload, 'settings.mcp.feedback.saved');
      return;
    }
    if (editor.kind === 'token') {
      const action = editor.action;
      if (!action) return;
      const trimmedToken = tokenInput.trim();
      if (!trimmedToken) {
        setEditorError(t('settings.mcp.errors.tokenRequired'));
        return;
      }
      void executeMutation(
        editor.deviceId,
        action.id,
        { bearerToken: trimmedToken },
        'settings.mcp.feedback.tokenSaved',
      );
      return;
    }
    if (editor.kind === 'header') {
      const action = editor.action;
      if (!action) return;
      const trimmedHeader = headerNameInput.trim();
      if (!isValidMcpHeaderName(trimmedHeader)) {
        setEditorError(t('settings.mcp.errors.invalidHeaderName'));
        return;
      }
      if (!headerValueInput.trim()) {
        setEditorError(t('settings.mcp.errors.headerValueRequired'));
        return;
      }
      void executeMutation(
        editor.deviceId,
        action.id,
        { headerName: trimmedHeader, headerValue: headerValueInput },
        'settings.mcp.feedback.headerSaved',
      );
    }
  }, [editor, executeMutation, headerNameInput, headerValueInput, nameInput, refreshEditorTicket, submitting, t, tokenInput, transportInput, urlInput]);

  const confirmRemoveToken = useCallback((deviceId: string, server: RemoteMcpServerSummary) => {
    const action = server.actions.removeToken;
    if (!action || submitting) return;
    const expectedGen = generationRef.current;
    Alert.alert(
      t('settings.mcp.confirm.removeTokenTitle'),
      t('settings.mcp.confirm.removeTokenBody', { name: server.name }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('settings.mcp.actions.removeToken'),
          style: 'destructive',
          onPress: () => {
            if (generationRef.current !== expectedGen) return;
            void executeMutation(deviceId, action.id, {}, 'settings.mcp.feedback.tokenRemoved');
          },
        },
      ],
    );
  }, [executeMutation, submitting, t]);

  const confirmRemoveHeader = useCallback((deviceId: string, server: RemoteMcpServerSummary, headerName: string) => {
    const action = server.actions.removeHeader;
    if (!action || submitting) return;
    const expectedGen = generationRef.current;
    Alert.alert(
      t('settings.mcp.confirm.removeHeaderTitle'),
      t('settings.mcp.confirm.removeHeaderBody', { header: headerName, name: server.name }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('settings.mcp.actions.removeHeader'),
          style: 'destructive',
          onPress: () => {
            if (generationRef.current !== expectedGen) return;
            void executeMutation(deviceId, action.id, { headerName }, 'settings.mcp.feedback.headerRemoved');
          },
        },
      ],
    );
  }, [executeMutation, submitting, t]);

  const confirmDeleteServer = useCallback((deviceId: string, server: RemoteMcpServerSummary) => {
    const action = server.actions.delete;
    if (!action || submitting) return;
    const expectedGen = generationRef.current;
    Alert.alert(
      t('settings.mcp.confirm.deleteTitle'),
      t('settings.mcp.confirm.deleteBody', { name: server.name }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('settings.mcp.actions.delete'),
          style: 'destructive',
          onPress: () => {
            if (generationRef.current !== expectedGen) return;
            void executeMutation(deviceId, action.id, {}, 'settings.mcp.feedback.deleted');
          },
        },
      ],
    );
  }, [executeMutation, submitting, t]);

  const headerRight = (
    <Pressable
      accessibilityLabel={t('settings.mcp.refresh')}
      accessibilityRole="button"
      disabled={devicesLoading}
      hitSlop={spacing.sm}
      onPress={() => void loadAll(true)}
      style={({ pressed }) => [styles.headerIconButton, pressed && styles.pressed]}
      testID="settings.mcp.refresh"
    >
      <RefreshCw color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  const editorTitle = editor?.kind === 'manage'
    ? editor.server.name
    : editor?.kind === 'create'
      ? t('settings.mcp.editor.addTitle')
      : editor?.kind === 'edit'
        ? t('settings.mcp.editor.editTitle')
        : editor?.kind === 'token'
          ? t('settings.mcp.editor.tokenTitle')
          : editor?.kind === 'header'
            ? t('settings.mcp.editor.headerTitle')
            : t('settings.mcp.title');

  const overlays = (
    <SheetModal
      backdropTestID="settings.mcp.editorBackdrop"
      keyboardAvoiding
      onBackdropPress={closeEditor}
      onRequestClose={closeEditor}
      visible={editor !== null}
    >
      <SheetSurface
        bottomInset={safeAreaInsets.bottom}
        heights={sheetHeights}
        onClose={closeEditor}
        onSnapChange={setSheetSnap}
        snap={sheetSnap}
        testID="settings.mcp.editorSheet"
        title={editorTitle}
      >
        {editor?.kind === 'manage' ? (
          <View style={styles.sheetBody}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {editor.server.name}
            </Text>
            <Text style={styles.sheetSubtitle} numberOfLines={2}>
              {`${editor.server.transport.toUpperCase()}${editor.server.url ? ` · ${editor.server.url}` : ''}`}
            </Text>
            {editor.server.description && <Text style={styles.sheetSubtitle}>{editor.server.description}</Text>}
            {editorError ? (
              <ErrorNotice accessibilityRole="alert" message={editorError} style={styles.sheetError} />
            ) : null}
            <View style={styles.sheetActionList}>
              {editor.server.actions.edit ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => openEditEditor(editor.deviceId, editor.deviceName, editor.server)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID="settings.mcp.manage.edit"
                >
                  <Text style={styles.sheetRowText}>{t('settings.mcp.actions.edit')}</Text>
                </Pressable>
              ) : null}
              {editor.server.actions.setToken ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => openTokenEditor(editor.deviceId, editor.deviceName, editor.server)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID="settings.mcp.manage.setToken"
                >
                  <Text style={styles.sheetRowText}>
                    {editor.server.hasToken ? t('settings.mcp.actions.replaceToken') : t('settings.mcp.actions.setToken')}
                  </Text>
                </Pressable>
              ) : null}
              {editor.server.actions.removeToken ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => confirmRemoveToken(editor.deviceId, editor.server)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID="settings.mcp.manage.removeToken"
                >
                  <Text style={styles.sheetRowDangerText}>{t('settings.mcp.actions.removeToken')}</Text>
                </Pressable>
              ) : null}
              {editor.server.actions.setHeader ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => openHeaderEditor(editor.deviceId, editor.deviceName, editor.server)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID="settings.mcp.manage.setHeader"
                >
                  <Text style={styles.sheetRowText}>{t('settings.mcp.actions.addHeader')}</Text>
                </Pressable>
              ) : null}
              {editor.server.headerNames.map((headerName) => (
                <Pressable
                  key={headerName}
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => confirmRemoveHeader(editor.deviceId, editor.server, headerName)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID={`settings.mcp.manage.removeHeader.${headerName}`}
                >
                  <Text style={styles.sheetRowDangerText} numberOfLines={1}>
                    {t('settings.mcp.actions.removeNamedHeader', { header: headerName })}
                  </Text>
                </Pressable>
              ))}
              {editor.server.actions.delete ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => confirmDeleteServer(editor.deviceId, editor.server)}
                  style={({ pressed }) => [styles.sheetRowButton, pressed && styles.pressed]}
                  testID="settings.mcp.manage.delete"
                >
                  <View style={styles.sheetRowInline}>
                    <Trash2 color={colors.destructive} size={iconSize.md} strokeWidth={iconStroke.regular} />
                    <Text style={styles.sheetRowDangerText}>{t('settings.mcp.actions.delete')}</Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : editor ? (
          <View style={styles.sheetBody}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {editor.kind === 'create'
                ? t('settings.mcp.editor.addTitle')
                : editor.kind === 'edit'
                  ? t('settings.mcp.editor.editTitle')
                  : editor.kind === 'token'
                    ? t('settings.mcp.editor.tokenTitle')
                    : t('settings.mcp.editor.headerTitle')}
            </Text>
            <Text style={styles.sheetSubtitle} numberOfLines={1}>
              {editor.deviceName}
            </Text>
            {editorError ? (
              <ErrorNotice accessibilityRole="alert" message={editorError} style={styles.sheetError} />
            ) : null}

            {editor.kind === 'create' || editor.kind === 'edit' ? (
              <>
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.url')}</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                  keyboardType="url"
                  onChangeText={handleUrlChange}
                  placeholder={t('settings.mcp.fields.urlPlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID="settings.mcp.input.url"
                  value={urlInput}
                />
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.name')}</Text>
                <TextInput
                  autoCapitalize="none"
                  editable={!submitting}
                  maxLength={60}
                  onChangeText={(value) => {
                    setNameTouched(true);
                    setNameInput(value);
                  }}
                  placeholder={t('settings.mcp.fields.namePlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID="settings.mcp.input.name"
                  value={nameInput}
                />
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.transport')}</Text>
                <View style={styles.transportRow}>
                  {(['http', 'sse'] as const).map((option) => {
                    const selected = transportInput === option;
                    return (
                      <Pressable
                        key={option}
                        accessibilityRole="radio"
                        accessibilityState={{ selected }}
                        disabled={submitting}
                        onPress={() => {
                          setTransportTouched(true);
                          setTransportInput(option);
                        }}
                        style={[styles.transportChip, selected && styles.transportChipSelected]}
                        testID={`settings.mcp.transport.${option}`}
                      >
                        <Text style={selected ? styles.transportChipTextSelected : styles.transportChipText}>
                          {option.toUpperCase()}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}

            {editor.kind === 'token' ? (
              <>
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.token')}</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                  onChangeText={setTokenInput}
                  placeholder={t('settings.mcp.fields.tokenPlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  secureTextEntry
                  style={styles.input}
                  testID="settings.mcp.input.token"
                  value={tokenInput}
                />
              </>
            ) : null}

            {editor.kind === 'header' ? (
              <>
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.headerName')}</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                  onChangeText={setHeaderNameInput}
                  placeholder={t('settings.mcp.fields.headerNamePlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID="settings.mcp.input.headerName"
                  value={headerNameInput}
                />
                <Text style={styles.fieldLabel}>{t('settings.mcp.fields.headerValue')}</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                  onChangeText={setHeaderValueInput}
                  placeholder={t('settings.mcp.fields.headerValuePlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  secureTextEntry
                  style={styles.input}
                  testID="settings.mcp.input.headerValue"
                  value={headerValueInput}
                />
              </>
            ) : null}

            <View style={styles.sheetFooterButtons}>
              <MainWindowActionButton
                action={{
                  disabled: submitting,
                  label: t('shared.cancel'),
                  onPress: closeEditor,
                  testID: 'settings.mcp.editor.cancel',
                }}
                style={styles.sheetFooterButton}
              />
              {!(editor.kind === 'create' && editor.createUnconfirmed) ? (
                <MainWindowActionButton
                  action={{
                    busy: submitting,
                    label: editor.kind === 'create' ? t('settings.mcp.actions.add') : t('settings.mcp.actions.save'),
                    onPress: handleSubmitEditor,
                    testID: 'settings.mcp.editor.submit',
                    tone: 'primary',
                  }}
                  style={styles.sheetFooterButton}
                />
              ) : null}
            </View>
          </View>
        ) : null}
      </SheetSurface>
    </SheetModal>
  );

  return (
    <SettingsSubpage
      headerRight={headerRight}
      keyboardShouldPersistTaps="handled"
      overlays={overlays}
      testID="settings.mcp"
      title={t('settings.mcp.title')}
    >
      <Text style={styles.pageHint}>{t('settings.mcp.description')}</Text>

      {bannerMessage ? (
        <View style={styles.feedbackBanner} testID="settings.mcp.feedback">
          <Text style={styles.feedbackText}>{bannerMessage}</Text>
        </View>
      ) : null}

      {devicesError ? (
        <ErrorNotice accessibilityRole="alert" message={devicesError} style={styles.errorBlock}>
          <MainWindowActionButton
            action={{
              busy: devicesLoading,
              label: t('settings.mcp.retry'),
              onPress: () => void loadAll(true),
              testID: 'settings.mcp.retryDevices',
            }}
            style={styles.retryButton}
          />
        </ErrorNotice>
      ) : null}

      {devicesLoading && devices.length === 0 ? (
        <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
      ) : null}

      {!devicesLoading && !devicesError && devices.length === 0 ? (
        <View style={styles.emptyBlock} testID="settings.mcp.emptyDevices">
          <Text style={styles.emptyText}>{t('settings.mcp.emptyDevices')}</Text>
        </View>
      ) : null}

      {devices.map((device) => {
        const snapshot = snapshots[device.deviceId];
        const loading = loadingByDevice[device.deviceId] === true;
        const offline = !device.online;
        const disabledRemote = device.online && device.remoteControlEnabled === false;

        return (
          <SettingsGroup
            key={device.deviceId}
            testID={`settings.mcp.device.${device.deviceId}`}
            title={device.name}
          >
            {offline ? (
              <View style={styles.stateRow}>
                <Text style={styles.stateText}>{t('settings.mcp.deviceOffline')}</Text>
              </View>
            ) : disabledRemote ? (
              <View style={styles.stateRow}>
                <Text style={styles.stateText}>{t('settings.mcp.errors.revoked')}</Text>
              </View>
            ) : loading && !snapshot ? (
              <View style={styles.stateRow}>
                <ActivityIndicator color={colors.textSecondary} size="small" />
                <Text style={styles.stateText}>{t('settings.mcp.loading')}</Text>
              </View>
            ) : snapshot?.status === 'host-unsupported' ? (
              <View style={styles.stateRow}>
                <Text style={styles.stateText}>{t('settings.mcp.errors.hostUnsupported')}</Text>
              </View>
            ) : snapshot?.status === 'update-required' ? (
              <View style={styles.stateRow}>
                <Text style={styles.stateText}>{t('settings.mcp.errors.updateRequired')}</Text>
              </View>
            ) : snapshot?.status === 'revoked' ? (
              <View style={styles.stateRow}>
                <Text style={styles.stateText}>{t('settings.mcp.errors.revoked')}</Text>
              </View>
            ) : snapshot?.status === 'unavailable' ? (
              <View style={styles.stateColumn}>
                <Text style={styles.stateText}>{t('settings.mcp.errors.unavailable')}</Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void loadDeviceSnapshot(device.deviceId, generationRef.current)}
                  style={({ pressed }) => [styles.inlineRetryButton, pressed && styles.pressed]}
                  testID={`settings.mcp.retry.${device.deviceId}`}
                >
                  <Text style={styles.inlineRetryText}>{t('settings.mcp.retry')}</Text>
                </Pressable>
              </View>
            ) : snapshot?.status === 'supported' ? (
              <>
                {snapshot.servers.length === 0 ? (
                  <View style={styles.stateRow}>
                    <Text style={styles.stateText}>{t('settings.mcp.emptyServers')}</Text>
                  </View>
                ) : (
                  snapshot.servers.map((server) => {
                    const metaParts = [server.transport.toUpperCase()];
                    if (server.hasToken) metaParts.push(t('settings.mcp.badges.token'));
                    if (server.headerNames.length > 0) {
                      metaParts.push(t('settings.mcp.badges.headers', { count: server.headerNames.length }));
                    }
                    return (
                      <ActionInfoRow
                        key={server.itemId}
                        accessibilityLabel={server.name}
                        label={server.name}
                        onPress={() => openManageSheet(device, server)}
                        testID={`settings.mcp.server.${device.deviceId}.${server.serverId}`}
                        value={metaParts.join(' · ')}
                      />
                    );
                  })
                )}
                {snapshot.createAction ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => openCreateEditor(device, snapshot.createAction!)}
                    style={({ pressed }) => [styles.addRow, pressed && styles.pressed]}
                    testID={`settings.mcp.add.${device.deviceId}`}
                  >
                    <Plus color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                    <Text style={styles.addRowText}>{t('settings.mcp.actions.addServer')}</Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}
          </SettingsGroup>
        );
      })}
    </SettingsSubpage>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    pageHint: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      marginBottom: spacing.md,
    },
    headerIconButton: {
      padding: spacing.xs,
      borderRadius: radius.pill,
    },
    pressed: {
      opacity: 0.72,
    },
    loading: {
      marginVertical: spacing.xl,
    },
    errorBlock: {
      marginBottom: spacing.md,
    },
    retryButton: {
      marginTop: spacing.sm,
      alignSelf: 'flex-start',
    },
    feedbackBanner: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.container,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      marginBottom: spacing.md,
    },
    feedbackText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    emptyBlock: {
      paddingVertical: spacing.xl,
      alignItems: 'center',
    },
    emptyText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      textAlign: 'center',
    },
    stateRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    stateColumn: {
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    stateText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    inlineRetryButton: {
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    inlineRetryText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    addRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    addRowText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    sheetBody: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.lg,
      gap: spacing.sm,
    },
    sheetTitle: {
      fontSize: typeScale.subtitle,
      lineHeight: lineHeight.subtitle,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    sheetSubtitle: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      marginBottom: spacing.xs,
    },
    sheetError: {
      marginBottom: spacing.xs,
    },
    sheetActionList: {
      gap: spacing.xs,
    },
    sheetRowButton: {
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
    },
    sheetRowInline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    sheetRowText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    sheetRowDangerText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.destructive,
    },
    fieldLabel: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.textSecondary,
      marginTop: spacing.xs,
    },
    input: {
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceChip,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radius.control,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    transportRow: {
      flexDirection: 'row',
      gap: spacing.sm,
    },
    transportChip: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceChip,
    },
    transportChipSelected: {
      backgroundColor: colors.cta,
      borderColor: colors.cta,
    },
    transportChipText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    transportChipTextSelected: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.ctaText,
    },
    sheetFooterButtons: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: spacing.md,
    },
    sheetFooterButton: {
      flex: 1,
    },
  });
}
