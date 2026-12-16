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
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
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

type MemoryDraft = Pick<MakerMemoryRemoteDetail, 'title' | 'body'>;

function checkDraft(draft: MemoryDraft, detail: MakerMemoryRemoteDetail | null) {
  const title = draft.title.replace(/\s+/g, ' ').trim();
  const body = draft.body.trim();
  const tooLong = memoryBodyTooLong(body);
  const dirty = !!detail && (title !== detail.title || body !== detail.body);
  return { dirty, tooLong, invalid: !title || !body || tooLong };
}

interface MakerMemoryEntrySheetProps {
  visible: boolean;
  onClose(): void;
  deviceId: string;
  online: boolean;
  target: MobileMemoryEntryTarget | null;
}

export function MakerMemoryEntrySheet({ visible, target, ...props }: MakerMemoryEntrySheetProps) {
  if (!visible || !target) return null;
  const targetKey = JSON.stringify([props.deviceId, target.scope, target.task?.workingDir, target.task?.remoteHostId, target.filename]);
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

  const [mode, setMode] = useState<SheetMode>('loading');
  const [attempt, setAttempt] = useState(0);
  const [scopeKey, setScopeKey] = useState<string | null>(null);
  const [scopeSummary, setScopeSummary] = useState<MakerMemoryRemoteScopeSummary | null>(null);
  const [detail, setDetail] = useState<MakerMemoryRemoteDetail | null>(null);
  const [latest, setLatest] = useState<MakerMemoryRemoteDetail | null>(null);
  const [draft, setDraftState] = useState<MemoryDraft>({ title: '', body: '' });
  const draftRef = useRef(draft);
  const setDraft = useCallback((next: MemoryDraft) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [busy, setBusy] = useState(false);
  const [changedNotice, setChangedNotice] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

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
        if (cancelled || !isCurrent()) return;
        setScopeKey(loaded.scopeKey);
        setScopeSummary(loaded.scope);
        setDetail(loaded.detail);
        setDraft({ title: loaded.detail.title, body: loaded.detail.body });
        setMode('detail');
      })
      .catch((error: unknown) => {
        if (cancelled || !isCurrent()) return;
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
  }, [attempt, invokeRemote, isCurrent, setDraft, target.filename, target.scope, target.task]);

  const { dirty, tooLong, invalid } = checkDraft(draft, detail);

  const persist = useCallback(
    async (base: MakerMemoryRemoteDetail, submitted: MemoryDraft): Promise<boolean> => {
      if (!scopeKey || !isCurrent() || inFlight.current) return false;
      inFlight.current = true;
      setBusy(true);
      setSaveState('saving');
      try {
        const updated = await invokeRemote<MakerMemoryRemoteDetail>(MAKER_MEMORY_REMOTE_ACTION.UPDATE, {
          scopeKey,
          filename: base.filename,
          title: submitted.title,
          body: submitted.body,
          expectedUpdatedAt: base.updatedAt,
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
          setSaveState('conflict');
          const refreshed = await invokeRemote<MakerMemoryRemoteReadResult>(
            MAKER_MEMORY_REMOTE_ACTION.READ,
            { scopeKey, filename: base.filename },
          ).catch(() => null);
          if (isCurrent() && refreshed) setLatest(refreshed.detail);
          return false;
        }
        setSaveState('error');
        return false;
      } finally {
        inFlight.current = false;
        if (isCurrent()) setBusy(false);
      }
    },
    [invokeRemote, isCurrent, scopeKey, setDraft],
  );

  const handleDone = () => {
    if (!detail || inFlight.current || leaving.current || !isCurrent()) return;
    const submitted = draftRef.current;
    const state = checkDraft(submitted, detail);
    if (!state.dirty) {
      setMode('detail');
      return;
    }
    if (state.invalid) return;
    void persist(detail, submitted);
  };

  const leave = async (close: boolean) => {
    if (inFlight.current || leaving.current || !isCurrent()) return;
    leaving.current = true;
    try {
      const submitted = draftRef.current;
      const state = checkDraft(submitted, detail);
      if (mode === 'edit' && state.dirty && detail) {
        const saved = online && !state.invalid && saveState !== 'conflict' && await persist(detail, submitted);
        if (!isCurrent()) return;
        if (!saved) {
          const discard = await new Promise<boolean>((resolve) => {
            Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
              { text: t('devices.common.cancel'), style: 'cancel', onPress: () => resolve(false) },
              { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => resolve(true) },
            ], { cancelable: true, onDismiss: () => resolve(false) });
          });
          if (!discard || !isCurrent()) return;
          setDraft({ title: detail.title, body: detail.body });
          setLatest(null);
          setSaveState('idle');
        }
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
    const next = latest ?? (await invokeRemote<MakerMemoryRemoteReadResult>(
      MAKER_MEMORY_REMOTE_ACTION.READ,
      { scopeKey, filename: detail.filename },
    ).then((res) => res.detail).catch(() => null));
    inFlight.current = false;
    if (!isCurrent()) return;
    setBusy(false);
    if (!next) return;
    setDetail(next);
    if (keepDraft) {
      await persist(next, draftRef.current);
      return;
    }
    setDraft({ title: next.title, body: next.body });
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
                  setLatest(null);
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
                  setDraft({ ...draftRef.current, title });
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
                  setDraft({ ...draftRef.current, body });
                }}
                placeholderTextColor={colors.textPlaceholder}
                style={[styles.input, styles.multiline]}
              />
            </View>
            {tooLong ? (
              <Text accessibilityRole="alert" style={[styles.note, styles.error]}>
                {tr('memoryTooLong')}
              </Text>
            ) : invalid ? (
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
                  || (dirty && invalid)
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
