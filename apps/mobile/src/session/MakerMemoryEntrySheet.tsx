import { useCallback, useEffect, useRef, useState } from 'react';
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
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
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
import { companionMemoryDate, memoryBodyTooLong } from './useCompanionMemory';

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

export function MakerMemoryEntrySheet({
  visible,
  onClose,
  deviceId,
  online,
  target,
}: {
  visible: boolean;
  onClose(): void;
  deviceId: string;
  online: boolean;
  target: MobileMemoryEntryTarget | null;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLinkActions();
  const tr = (key: string, values?: Record<string, string>) => t(`devices.companionProfile.${key}`, values);
  const alive = useRef(true);

  const [mode, setMode] = useState<SheetMode>('loading');
  const [attempt, setAttempt] = useState(0);
  const [scopeKey, setScopeKey] = useState<string | null>(null);
  const [scopeSummary, setScopeSummary] = useState<MakerMemoryRemoteScopeSummary | null>(null);
  const [detail, setDetail] = useState<MakerMemoryRemoteDetail | null>(null);
  const [latest, setLatest] = useState<MakerMemoryRemoteDetail | null>(null);
  const [draft, setDraft] = useState({ title: '', body: '' });
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [busy, setBusy] = useState(false);
  const [changedNotice, setChangedNotice] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

  const invokeRemote = useCallback(
    async <T,>(actionId: MakerMemoryRemoteActionId, input: Record<string, unknown>): Promise<T> => {
      await openLink(deviceId);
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
    [deviceId, invoke, openLink],
  );

  const targetKey = target
    ? `${deviceId}\0${target.scope ?? ''}\0${target.task?.workingDir ?? ''}\0${target.task?.remoteHostId ?? ''}\0${target.filename}`
    : '';

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible || !target) return;
    let cancelled = false;
    setMode('loading');
    setChangedNotice(false);
    setDeleteFailed(false);
    setLatest(null);
    setSaveState('idle');
    void invokeRemote<MakerMemoryRemoteReadResult>(MAKER_MEMORY_REMOTE_ACTION.READ, {
      filename: target.filename,
      ...(target.scope ? { scope: target.scope } : {}),
      ...(target.scope !== 'user' && target.task ? { task: target.task } : {}),
    })
      .then((loaded) => {
        if (cancelled || !alive.current) return;
        setScopeKey(loaded.scopeKey);
        setScopeSummary(loaded.scope);
        setDetail(loaded.detail);
        setDraft({ title: loaded.detail.title, body: loaded.detail.body });
        setMode('detail');
      })
      .catch((error: unknown) => {
        if (cancelled || !alive.current) return;
        if (error instanceof UnsupportedRemoteMemoryError) {
          setMode('unsupported');
          return;
        }
        if (error instanceof RemoteMemoryDomainError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_PARAMS')) {
          setMode('missing');
          return;
        }
        setMode('error');
      });
    return () => {
      cancelled = true;
    };
  }, [visible, targetKey, attempt, invokeRemote]);

  const titleMissing = !draft.title.trim();
  const bodyMissing = !draft.body.trim();
  const tooLong = memoryBodyTooLong(draft.body);
  const dirty = detail
    ? draft.title.replace(/\s+/g, ' ').trim() !== detail.title || draft.body.trim() !== detail.body
    : false;

  const persist = useCallback(
    async (base: MakerMemoryRemoteDetail): Promise<boolean> => {
      if (!scopeKey) return false;
      setBusy(true);
      setSaveState('saving');
      try {
        const updated = await invokeRemote<MakerMemoryRemoteDetail>(MAKER_MEMORY_REMOTE_ACTION.UPDATE, {
          scopeKey,
          filename: base.filename,
          title: draft.title,
          body: draft.body,
          expectedUpdatedAt: base.updatedAt,
        });
        if (!alive.current) return false;
        setDetail(updated);
        setDraft({ title: updated.title, body: updated.body });
        setLatest(null);
        setSaveState('saved');
        setMode('detail');
        return true;
      } catch (error) {
        if (!alive.current) return false;
        if (isConflictError(error)) {
          setSaveState('conflict');
          const refreshed = await invokeRemote<MakerMemoryRemoteReadResult>(
            MAKER_MEMORY_REMOTE_ACTION.READ,
            { scopeKey, filename: base.filename },
          ).catch(() => null);
          if (alive.current && refreshed) setLatest(refreshed.detail);
          return false;
        }
        if (error instanceof RemoteMemoryDomainError && error.code === 'NOT_FOUND') {
          setMode('missing');
          return false;
        }
        setSaveState('error');
        return false;
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [draft.body, draft.title, invokeRemote, scopeKey],
  );

  const handleDone = () => {
    if (!detail) return;
    if (!dirty) {
      setMode('detail');
      return;
    }
    if (titleMissing || bodyMissing || tooLong) return;
    void persist(detail);
  };

  const handleUseLatest = async () => {
    if (!scopeKey || !detail) return;
    const next = latest ?? (await invokeRemote<MakerMemoryRemoteReadResult>(
      MAKER_MEMORY_REMOTE_ACTION.READ,
      { scopeKey, filename: detail.filename },
    ).then((res) => res.detail).catch(() => null));
    if (!alive.current || !next) {
      setSaveState('error');
      return;
    }
    setDetail(next);
    setDraft({ title: next.title, body: next.body });
    setLatest(null);
    setSaveState('idle');
  };

  const handleKeepMine = async () => {
    if (!scopeKey || !detail) return;
    const next = latest ?? (await invokeRemote<MakerMemoryRemoteReadResult>(
      MAKER_MEMORY_REMOTE_ACTION.READ,
      { scopeKey, filename: detail.filename },
    ).then((res) => res.detail).catch(() => null));
    if (!alive.current || !next) {
      setSaveState('error');
      return;
    }
    setDetail(next);
    await persist(next);
  };

  const handleDelete = () => {
    if (!detail || !scopeKey || busy) return;
    Alert.alert(
      t('message.learning.memoryDeleteTitle'),
      t('message.learning.memoryDeleteConfirm', { title: detail.title }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('message.delete'),
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            setDeleteFailed(false);
            void invokeRemote<{ deleted: boolean }>(MAKER_MEMORY_REMOTE_ACTION.DELETE, {
              scopeKey,
              filename: detail.filename,
              expectedUpdatedAt: detail.updatedAt,
            })
              .then(() => {
                if (alive.current) onClose();
              })
              .catch((error: unknown) => {
                if (!alive.current) return;
                if (isConflictError(error)) {
                  setChangedNotice(true);
                  setAttempt((value) => value + 1);
                  return;
                }
                if (error instanceof RemoteMemoryDomainError && error.code === 'NOT_FOUND') {
                  onClose();
                  return;
                }
                setDeleteFailed(true);
              })
              .finally(() => {
                if (alive.current) setBusy(false);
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
      visible={visible && !!target}
      title={headerTitle}
      onClose={onClose}
      onBack={mode === 'edit' ? () => setMode('detail') : undefined}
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
                  setLatest(null);
                  setMode('edit');
                }}
                disabled={busy || !online}
                testID="makerMemory.edit"
              />
              <CompanionSettingsRow
                icon={null}
                label={t('message.delete')}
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
                  onPress={() => void handleUseLatest()}
                  disabled={busy}
                  testID="makerMemory.useLatest"
                />
                <CompanionSettingsRow
                  icon={null}
                  label={tr('memoryKeepMine')}
                  onPress={() => void handleKeepMine()}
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
