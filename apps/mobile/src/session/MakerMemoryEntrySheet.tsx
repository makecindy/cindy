import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import {
  MAKER_MEMORY_CHANGED,
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  MAKER_MEMORY_TITLE_MAX,
  parseMakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteActionId,
  type MakerMemoryRemoteDetail,
  type MakerMemoryRemoteReadResult,
  type MakerMemoryRemoteScopeSummary,
  type MakerMemoryRemoteTaskLocation,
} from '@cindy/maker-shared/maker-memory-remote';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { CompanionSettingsRow } from './CompanionSettingsRow';
import { CompanionSheet } from './CompanionSheet';
import { coldStartRelayKey } from './mobileColdStartCache';
import { companionMemoryDate, memoryBodyTooLong } from './useCompanionMemory';

const MAX_MEMORY_ENTRY_CACHE = 48;

interface MemoryEntryCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

const makerMemoryEntryCache = new Map<string, MakerMemoryRemoteReadResult>();

export function clearMakerMemoryEntryCache(): void {
  makerMemoryEntryCache.clear();
}

function captureMemoryCacheScope(): MemoryEntryCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isMemoryCacheScopeCurrent(scope: MemoryEntryCacheScope | null): scope is MemoryEntryCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function memoryEntryIdentity(deviceId: string, target: MobileMemoryEntryTarget): string {
  return JSON.stringify([
    deviceId,
    target.scope ?? '',
    target.task?.workingDir ?? '',
    target.task?.remoteHostId ?? '',
    target.filename,
  ]);
}

function memoryEntryCacheKey(
  scope: MemoryEntryCacheScope,
  deviceId: string,
  target: MobileMemoryEntryTarget,
): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    memoryEntryIdentity(deviceId, target),
  ]);
}

function getCachedMemoryEntry(
  deviceId: string,
  target: MobileMemoryEntryTarget,
): MakerMemoryRemoteReadResult | null {
  const scope = captureMemoryCacheScope();
  if (!scope || !deviceId) return null;
  const key = memoryEntryCacheKey(scope, deviceId, target);
  const entry = makerMemoryEntryCache.get(key);
  if (!entry) return null;
  makerMemoryEntryCache.delete(key);
  makerMemoryEntryCache.set(key, entry);
  return entry;
}

function putCachedMemoryEntry(
  scope: MemoryEntryCacheScope | null,
  deviceId: string,
  target: MobileMemoryEntryTarget,
  result: MakerMemoryRemoteReadResult,
): void {
  if (!isMemoryCacheScopeCurrent(scope) || !deviceId) return;
  const key = memoryEntryCacheKey(scope, deviceId, target);
  makerMemoryEntryCache.delete(key);
  makerMemoryEntryCache.set(key, result);
  while (makerMemoryEntryCache.size > MAX_MEMORY_ENTRY_CACHE) {
    const oldest = makerMemoryEntryCache.keys().next().value;
    if (oldest === undefined) return;
    makerMemoryEntryCache.delete(oldest);
  }
}

function deleteCachedMemoryEntry(
  deviceId: string,
  target: MobileMemoryEntryTarget,
): void {
  const scope = captureMemoryCacheScope();
  if (!scope || !deviceId) return;
  makerMemoryEntryCache.delete(memoryEntryCacheKey(scope, deviceId, target));
}

subscribeMobileAuthOwner(() => {
  clearMakerMemoryEntryCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearMakerMemoryEntryCache();
});

const REMOTE_CLIENT = {
  protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
  primitives: [],
};

export interface MobileMemoryEntryTarget {
  filename: string;
  title: string;
  scope?: 'user' | 'project';
  task?: MakerMemoryRemoteTaskLocation | null;
}

class UnsupportedRemoteMemoryError extends Error {
  constructor() {
    super('UNSUPPORTED_CAPABILITY');
    this.name = 'UnsupportedRemoteMemoryError';
  }
}

class RemoteMemoryDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteMemoryDomainError';
  }
}

function errorCodeOf(error: unknown): string | null {
  if (error instanceof RemoteMemoryDomainError) return error.code;
  const text = error instanceof Error ? error.message : String(error ?? '');
  const match = /^\[([A-Z0-9_]+)\]/.exec(text);
  if (match) return match[1]!;
  if (/(^|\s)NOT_FOUND(\s|:|$)/.test(text)) return 'NOT_FOUND';
  if (/(^|\s)UNSUPPORTED_CAPABILITY(\s|:|$)/.test(text)) return 'UNSUPPORTED_CAPABILITY';
  return null;
}

function isConflictError(error: unknown): boolean {
  return error instanceof RemoteMemoryDomainError
    && error.code === 'PRECONDITION_FAILED'
    && error.message.includes(MAKER_MEMORY_CHANGED);
}

type SheetMode = 'loading' | 'detail' | 'edit' | 'missing' | 'unsupported' | 'error';
type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

interface MakerMemoryEntrySheetProps {
  visible: boolean;
  onClose(): void;
  deviceId: string;
  online: boolean;
  target: MobileMemoryEntryTarget | null;
}

export function MakerMemoryEntrySheet({ visible, target, ...props }: MakerMemoryEntrySheetProps) {
  if (!visible || !target) return null;
  const targetKey = memoryEntryIdentity(props.deviceId, target);
  return <MemoryEntrySheet key={targetKey} {...props} target={target} />;
}

function MemoryEntrySheet({ onClose, deviceId, online, target }: Omit<MakerMemoryEntrySheetProps, 'visible' | 'target'> & {
  target: MobileMemoryEntryTarget;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLinkActions();
  const tr = (key: string, values?: Record<string, string>) => t(`devices.companionProfile.${key}`, values);
  const alive = useRef(true);
  const owner = useRef(getMobileAuthOwner());
  const inFlight = useRef(false);
  const leaving = useRef(false);
  const isCurrent = useCallback(() => alive.current && isMobileAuthOwnerCurrent(owner.current), []);

  const entryKey = memoryEntryIdentity(deviceId, target);
  const [initialCached] = useState(() => getCachedMemoryEntry(deviceId, target));
  const [mode, setMode] = useState<SheetMode>(() => (initialCached ? 'detail' : 'loading'));
  const [attempt, setAttempt] = useState(0);
  const [scopeKey, setScopeKey] = useState<string | null>(() => initialCached?.scopeKey ?? null);
  const [scopeSummary, setScopeSummary] = useState<MakerMemoryRemoteScopeSummary | null>(() => initialCached?.scope ?? null);
  const [detail, setDetail] = useState<MakerMemoryRemoteDetail | null>(() => initialCached?.detail ?? null);
  const [latest, setLatest] = useState<MakerMemoryRemoteDetail | null>(null);
  const [draft, setDraft] = useState(() => ({
    title: initialCached?.detail.title ?? '',
    body: initialCached?.detail.body ?? '',
  }));
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [busy, setBusy] = useState(false);
  const [changedNotice, setChangedNotice] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const modeRef = useRef<SheetMode>(mode);
  modeRef.current = mode;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const loadedEntryRef = useRef<string | null>(initialCached ? entryKey : null);
  const writeSeqRef = useRef(0);
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetWorkingDir = target.task?.workingDir;
  const targetRemoteHostId = target.task?.remoteHostId;

  const invokeRemote = useCallback(
    async <T,>(actionId: MakerMemoryRemoteActionId, input: Record<string, unknown>): Promise<T> => {
      await openLink(deviceId);
      if (!isCurrent()) throw new Error('Memory entry is no longer active');
      let raw: unknown;
      try {
        raw = await invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
          {
            client: REMOTE_CLIENT,
            collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
            actionId,
            input,
          },
        ]);
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === 'NOT_FOUND' || code === 'UNSUPPORTED_CAPABILITY') {
          throw new UnsupportedRemoteMemoryError();
        }
        throw error;
      }
      const envelope = parseMakerMemoryRemoteEnvelope<T>(
        raw && typeof raw === 'object' ? (raw as { result?: unknown }).result : null,
      );
      if (!envelope) throw new Error('Invalid remote memory response');
      if (!envelope.ok) throw new RemoteMemoryDomainError(envelope.code, envelope.message);
      return envelope.value;
    },
    [deviceId, invoke, isCurrent, openLink],
  );

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const currentTarget = targetRef.current;
    const cacheScope = captureMemoryCacheScope();
    const cached = getCachedMemoryEntry(deviceId, currentTarget);
    const sameEntry = loadedEntryRef.current === entryKey;
    loadedEntryRef.current = entryKey;
    const keepEditing = () => sameEntry && modeRef.current === 'edit' && detailRef.current !== null;
    const hydratedCached = Boolean(cached && attempt === 0);
    const hasVisibleDetail = hydratedCached || (sameEntry && detailRef.current !== null && attempt === 0);
    if (!keepEditing()) {
      if (hydratedCached && cached) {
        setScopeKey(cached.scopeKey);
        setScopeSummary(cached.scope);
        setDetail(cached.detail);
        setDraft({ title: cached.detail.title, body: cached.detail.body });
        setMode('detail');
      } else if (!hasVisibleDetail) {
        setMode('loading');
      }
      setChangedNotice(false);
      setDeleteFailed(false);
      latestRef.current = null;
      setLatest(null);
      setSaveState('idle');
    }
    const readSeq = writeSeqRef.current;
    const taskLocation = targetWorkingDir !== undefined
      ? {
          workingDir: targetWorkingDir,
          ...(targetRemoteHostId !== undefined ? { remoteHostId: targetRemoteHostId } : {}),
        }
      : undefined;
    void invokeRemote<MakerMemoryRemoteReadResult>(MAKER_MEMORY_REMOTE_ACTION.READ, {
      filename: target.filename,
      ...(target.scope ? { scope: target.scope } : {}),
      ...(target.scope !== 'user' && taskLocation ? { task: taskLocation } : {}),
    })
      .then((loaded) => {
        if (cancelled || !isCurrent() || writeSeqRef.current !== readSeq) return;
        const base = detailRef.current;
        if (keepEditing() && base) {
          const currentScopeKey = scopeKeyRef.current;
          if (currentScopeKey && loaded.scopeKey !== currentScopeKey) {
            return;
          }
          putCachedMemoryEntry(cacheScope, deviceId, currentTarget, loaded);
          setScopeKey(loaded.scopeKey);
          setScopeSummary(loaded.scope);
          if (
            loaded.detail.updatedAt !== base.updatedAt
            || loaded.detail.title !== base.title
            || loaded.detail.body !== base.body
          ) {
            latestRef.current = loaded.detail;
            setLatest(loaded.detail);
            setSaveState('conflict');
          } else {
            if (latestRef.current !== null) {
              latestRef.current = null;
              setLatest(null);
            }
            setSaveState((prev) => (prev === 'conflict' ? 'idle' : prev));
          }
          return;
        }
        putCachedMemoryEntry(cacheScope, deviceId, currentTarget, loaded);
        setScopeKey(loaded.scopeKey);
        setScopeSummary(loaded.scope);
        setDetail(loaded.detail);
        setDraft({ title: loaded.detail.title, body: loaded.detail.body });
        setMode('detail');
      })
      .catch((error: unknown) => {
        if (cancelled || !isCurrent() || writeSeqRef.current !== readSeq) return;
        if (error instanceof UnsupportedRemoteMemoryError) {
          deleteCachedMemoryEntry(deviceId, currentTarget);
          setMode('unsupported');
          return;
        }
        if (error instanceof RemoteMemoryDomainError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_PARAMS')) {
          deleteCachedMemoryEntry(deviceId, currentTarget);
          setMode('missing');
          return;
        }
        if (!hasVisibleDetail && !keepEditing()) setMode('error');
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, deviceId, entryKey, invokeRemote, isCurrent, target.filename, target.scope, targetRemoteHostId, targetWorkingDir]);

  const titleMissing = !draft.title.trim();
  const bodyMissing = !draft.body.trim();
  const tooLong = memoryBodyTooLong(draft.body);
  const dirty = detail
    ? draft.title.replace(/\s+/g, ' ').trim() !== detail.title || draft.body.trim() !== detail.body
    : false;

  const persist = useCallback(
    async (base: MakerMemoryRemoteDetail): Promise<boolean> => {
      if (!scopeKey || !isCurrent() || inFlight.current) return false;
      inFlight.current = true;
      setBusy(true);
      setSaveState('saving');
      const cacheScope = captureMemoryCacheScope();
      try {
        const updated = await invokeRemote<MakerMemoryRemoteDetail>(MAKER_MEMORY_REMOTE_ACTION.UPDATE, {
          scopeKey,
          filename: base.filename,
          title: draft.title,
          body: draft.body,
          expectedUpdatedAt: base.updatedAt,
        });
        writeSeqRef.current += 1;
        putCachedMemoryEntry(cacheScope, deviceId, target, {
          scopeKey,
          scope: scopeSummary,
          detail: updated,
        });
        if (!isCurrent()) return false;
        setDetail(updated);
        setDraft({ title: updated.title, body: updated.body });
        setLatest(null);
        setSaveState('saved');
        setMode('detail');
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        if (isConflictError(error)) {
          writeSeqRef.current += 1;
          setSaveState('conflict');
          const refreshed = await invokeRemote<MakerMemoryRemoteReadResult>(
            MAKER_MEMORY_REMOTE_ACTION.READ,
            { scopeKey, filename: base.filename },
          ).catch(() => null);
          if (isCurrent() && refreshed) {
            writeSeqRef.current += 1;
            putCachedMemoryEntry(cacheScope, deviceId, target, refreshed);
            latestRef.current = refreshed.detail;
            setLatest(refreshed.detail);
          }
          return false;
        }
        setSaveState('error');
        return false;
      } finally {
        inFlight.current = false;
        if (isCurrent()) setBusy(false);
      }
    },
    [deviceId, draft.body, draft.title, invokeRemote, isCurrent, scopeKey, scopeSummary, target],
  );

  const handleDone = () => {
    if (!detail || inFlight.current || leaving.current || !isCurrent()) return;
    if (!dirty) {
      const nextDetail = latestRef.current ?? latest ?? detail;
      setDetail(nextDetail);
      setDraft({ title: nextDetail.title, body: nextDetail.body });
      latestRef.current = null;
      setLatest(null);
      setSaveState('idle');
      setMode('detail');
      return;
    }
    if (titleMissing || bodyMissing || tooLong) return;
    void persist(detail);
  };

  const leave = async (close: boolean) => {
    if (inFlight.current || leaving.current || !isCurrent()) return;
    leaving.current = true;
    try {
      if (mode === 'edit' && dirty && detail) {
        const saved = online && !titleMissing && !bodyMissing && !tooLong
          && saveState !== 'conflict' && await persist(detail);
        if (!isCurrent()) return;
        if (!saved) {
          const discard = await new Promise<boolean>((resolve) => {
            Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
              { text: t('devices.common.cancel'), style: 'cancel', onPress: () => resolve(false) },
              { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => resolve(true) },
            ], { cancelable: true, onDismiss: () => resolve(false) });
          });
          if (!discard || !isCurrent()) return;
          const nextDetail = latestRef.current ?? detailRef.current ?? detail;
          setDetail(nextDetail);
          setDraft({ title: nextDetail.title, body: nextDetail.body });
          latestRef.current = null;
          setLatest(null);
          setSaveState('idle');
        }
      } else if (mode === 'edit' && latestRef.current) {
        const nextDetail = latestRef.current;
        setDetail(nextDetail);
        setDraft({ title: nextDetail.title, body: nextDetail.body });
        latestRef.current = null;
        setLatest(null);
        setSaveState('idle');
      }
      if (close) onClose();
      else setMode('detail');
    } finally {
      leaving.current = false;
    }
  };

  const resolveConflict = async (keepDraft: boolean) => {
    if (!scopeKey || !detail || !isCurrent() || inFlight.current || leaving.current) return;
    inFlight.current = true;
    setBusy(true);
    const next = latestRef.current ?? latest ?? (await invokeRemote<MakerMemoryRemoteReadResult>(
      MAKER_MEMORY_REMOTE_ACTION.READ,
      { scopeKey, filename: detail.filename },
    ).then((res) => res.detail).catch(() => null));
    inFlight.current = false;
    if (!isCurrent()) return;
    setBusy(false);
    if (!next) return;
    setDetail(next);
    if (keepDraft) {
      await persist(next);
      return;
    }
    setDraft({ title: next.title, body: next.body });
    latestRef.current = null;
    setLatest(null);
    setSaveState('idle');
  };

  const handleDelete = () => {
    if (!detail || !scopeKey || inFlight.current || !isCurrent()) return;
    Alert.alert(
      t('message.learning.memoryDeleteTitle'),
      t('message.learning.memoryDeleteConfirm', { title: detail.title }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('session.common.delete'),
          style: 'destructive',
          onPress: () => {
            if (!isCurrent() || inFlight.current) return;
            inFlight.current = true;
            setBusy(true);
            setDeleteFailed(false);
            void invokeRemote<{ deleted: boolean }>(MAKER_MEMORY_REMOTE_ACTION.DELETE, {
              scopeKey,
              filename: detail.filename,
              expectedUpdatedAt: detail.updatedAt,
            })
              .then(() => {
                writeSeqRef.current += 1;
                deleteCachedMemoryEntry(deviceId, target);
                if (isCurrent()) onClose();
              })
              .catch((error: unknown) => {
                if (!isCurrent()) return;
                if (isConflictError(error)) {
                  setChangedNotice(true);
                  setAttempt((value) => value + 1);
                  return;
                }
                if (error instanceof RemoteMemoryDomainError && error.code === 'NOT_FOUND') {
                  writeSeqRef.current += 1;
                  deleteCachedMemoryEntry(deviceId, target);
                  onClose();
                  return;
                }
                setDeleteFailed(true);
              })
              .finally(() => {
                inFlight.current = false;
                if (isCurrent()) setBusy(false);
              });
          },
        },
      ],
    );
  };

  const typeLabel = (type: MakerMemoryRemoteDetail['type']): string => {
    if (type === 'user') return t('message.learning.memoryScopeUser');
    if (type === 'feedback') return t('message.learning.memoryTypeFeedback');
    if (type === 'project') return t('message.learning.memoryTypeProject');
    return t('message.learning.memoryTypeReference');
  };

  const headerTitle = scopeSummary
    ? scopeSummary.kind === 'user'
      ? t('message.learning.memoryScopeUser')
      : (scopeSummary.name ?? scopeSummary.scopeKey)
    : target?.scope === 'user'
      ? t('message.learning.memoryScopeUser')
      : target?.scope === 'project'
        ? t('message.learning.memoryScopeProject')
        : tr('memoryEntries');

  const updatedTimestamp = detail ? Date.parse(detail.updatedAt) : Number.NaN;
  const formattedTime = Number.isFinite(updatedTimestamp)
    ? companionMemoryDate(updatedTimestamp, i18n.language, tr('memoryToday'), true)
    : '';
  const editable = !busy && online && saveState !== 'conflict';

  return (
    <CompanionSheet
      visible
      title={headerTitle}
      preventDismiss={busy || (mode === 'edit' && dirty)}
      onClose={() => void leave(true)}
      onBack={mode === 'edit' ? () => void leave(false) : undefined}
      initialSnap="full"
      testID="makerMemory.sheet"
    >
      <View style={styles.content}>
        {mode === 'loading' ? (
          <ActivityIndicator
            accessibilityLabel={t('devices.resources.loading')}
            color={colors.textSecondary}
            style={styles.spinner}
          />
        ) : mode === 'unsupported' ? (
          <Text selectable style={styles.note}>
            {t('message.learning.memoryHostUnsupported')}
          </Text>
        ) : mode === 'missing' ? (
          <Text selectable accessibilityRole="alert" style={styles.note}>
            {tr('memoryMissing')}
          </Text>
        ) : mode === 'error' ? (
          <View accessibilityRole="alert" style={styles.stack}>
            <Text selectable style={[styles.note, styles.error]}>
              {tr('memoryLoadFailed')}
            </Text>
            <MainWindowActionButton
              action={{
                label: t('devices.resources.retry'),
                disabled: !online,
                onPress: () => setAttempt((value) => value + 1),
              }}
            />
          </View>
        ) : mode === 'detail' && detail ? (
          <>
            {changedNotice ? (
              <Text accessibilityRole="alert" style={styles.note}>
                {tr('memoryChanged', { name: 'Cindy' })}
              </Text>
            ) : null}
            <View style={styles.stack}>
              <Text selectable accessibilityRole="header" style={styles.title}>
                {detail.title}
              </Text>
              <Text style={styles.note}>
                {[typeLabel(detail.type), formattedTime ? tr('memoryUpdated', { time: formattedTime }) : '']
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            <Text selectable style={styles.body}>
              {detail.body}
            </Text>
            {deleteFailed ? (
              <Text accessibilityRole="alert" style={[styles.note, styles.error]}>
                {tr('memoryDeleteFailed')}
              </Text>
            ) : null}
            <View style={styles.actions}>
              <CompanionSettingsRow
                icon={null}
                label={tr('memoryEdit')}
                onPress={() => {
                  setDraft({ title: detail.title, body: detail.body });
                  setSaveState('idle');
                  latestRef.current = null;
                  setLatest(null);
                  modeRef.current = 'edit';
                  setMode('edit');
                }}
                disabled={busy || !online}
                testID="makerMemory.edit"
              />
              <CompanionSettingsRow
                icon={null}
                label={t('session.common.delete')}
                onPress={handleDelete}
                disabled={busy || !online}
                busy={busy}
                destructive
                testID="makerMemory.delete"
              />
            </View>
          </>
        ) : mode === 'edit' && detail ? (
          <>
            {saveState === 'conflict' ? (
              <View accessibilityRole="alert" style={[styles.group, styles.notice]}>
                <Text style={styles.heading}>{tr('memoryChanged', { name: 'Cindy' })}</Text>
                {latest ? (
                  <Text selectable numberOfLines={8} style={styles.preview}>
                    {latest.body}
                  </Text>
                ) : null}
                <CompanionSettingsRow
                  icon={null}
                  label={tr('memoryUseLatest')}
                  onPress={() => void resolveConflict(false)}
                  disabled={busy}
                  testID="makerMemory.useLatest"
                />
                <CompanionSettingsRow
                  icon={null}
                  label={tr('memoryKeepMine')}
                  onPress={() => void resolveConflict(true)}
                  disabled={busy || !online}
                  testID="makerMemory.keepMine"
                />
              </View>
            ) : null}
            <View style={styles.field}>
              <Text style={styles.heading}>{t('message.learning.memoryTitleLabel')}</Text>
              <TextInput
                accessibilityLabel={t('message.learning.memoryTitleLabel')}
                value={draft.title}
                editable={editable}
                maxLength={MAKER_MEMORY_TITLE_MAX}
                onChangeText={(title) => {
                  setSaveState('idle');
                  setDraft((prev) => ({ ...prev, title }));
                }}
                placeholderTextColor={colors.textPlaceholder}
                style={styles.input}
              />
            </View>
            <View style={styles.field}>
              <Text style={styles.heading}>{t('message.learning.memoryBodyLabel')}</Text>
              <TextInput
                accessibilityLabel={t('message.learning.memoryBodyLabel')}
                value={draft.body}
                editable={editable}
                multiline
                onChangeText={(body) => {
                  setSaveState('idle');
                  setDraft((prev) => ({ ...prev, body }));
                }}
                placeholderTextColor={colors.textPlaceholder}
                style={[styles.input, styles.multiline]}
              />
            </View>
            {tooLong ? (
              <Text accessibilityRole="alert" style={[styles.note, styles.error]}>
                {tr('memoryTooLong')}
              </Text>
            ) : titleMissing || bodyMissing ? (
              <Text style={styles.note}>{tr('memoryRequired')}</Text>
            ) : null}
            {saveState === 'saving' ? (
              <ActivityIndicator
                accessibilityLabel={t('devices.resources.loading')}
                color={colors.textSecondary}
                style={styles.spinner}
              />
            ) : saveState === 'error' ? (
              <Text accessibilityRole="alert" style={[styles.note, styles.error]}>
                {tr('memorySaveFailed')}
              </Text>
            ) : null}
            <View style={styles.actions}>
              <CompanionSettingsRow
                icon={null}
                label={tr('memoryDone')}
                onPress={handleDone}
                disabled={
                  !online
                  || busy
                  || saveState === 'conflict'
                  || (dirty && (titleMissing || bodyMissing || tooLong))
                }
                testID="makerMemory.done"
              />
            </View>
          </>
        ) : null}
      </View>
    </CompanionSheet>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    content: { gap: spacing.lg, paddingBottom: spacing.xl },
    stack: { gap: spacing.sm },
    field: { gap: spacing.sm },
    note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textSecondary },
    error: { color: colors.errorText },
    heading: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    title: {
      fontSize: typeScale.subtitle,
      lineHeight: lineHeight.subtitle,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    body: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.bodyRelaxed,
      color: colors.textPrimary,
    },
    group: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.container,
      overflow: 'hidden',
    },
    actions: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.container,
      overflow: 'hidden',
      paddingHorizontal: spacing.lg,
    },
    notice: { padding: spacing.lg, gap: spacing.sm },
    preview: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      color: colors.textSecondary,
    },
    spinner: { paddingVertical: spacing.md },
    input: {
      minHeight: 44,
      borderRadius: radius.pill,
      borderColor: colors.border,
      borderWidth: 1,
      padding: spacing.md,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceElevated,
      fontSize: typeScale.body,
    },
    multiline: {
      minHeight: 180,
      borderRadius: radius.control,
      textAlignVertical: 'top',
    },
  });
