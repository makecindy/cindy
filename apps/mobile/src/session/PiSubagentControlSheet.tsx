import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { SubagentChildRun, SubagentRunDetail } from '@cindy/maker-shared/subagent-workspace';
import { isRemoteSubagentControlUpdateRequired } from '@cindy/maker-shared/agent-task';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  controlPiSubagent,
  piSubagentAvailableActions,
  readPiSubagentDetail,
  type PiSubagentControlAction,
  type PiSubagentTarget,
} from '@/device-link/piSubagentControl';
import { fontWeight, lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionSheet } from './CompanionSheet';

const POLL_MS = 1_000;

function currentChild(run: SubagentRunDetail, selectedChildId: string | null): SubagentChildRun | undefined {
  const children = run.children ?? [];
  const selected = children.find(child => child.id === selectedChildId || child.identityAliases?.includes(selectedChildId ?? '') === true);
  return selected ?? (children.length === 1 ? children[0] : undefined);
}

export function PiSubagentControlSheet({ target, visible, parentIsPi, onClose, onClosed }: {
  target: PiSubagentTarget;
  visible: boolean;
  parentIsPi: boolean;
  onClose(): void;
  onClosed(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { invoke } = useDeviceLink(target.deviceId);
  const { accountGeneration } = useAuth();
  const [run, setRun] = useState<SubagentRunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<'upgrade' | 'failed' | null>(null);
  const [error, setError] = useState<'upgrade' | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const scope = useRef(0);
  const alive = useRef(false);
  const busyRef = useRef(false);

  const read = useCallback(async () => {
    const generation = scope.current;
    const isCurrent = () => alive.current && scope.current === generation;
    try {
      const detail = await readPiSubagentDetail(invoke, target, () => {
        if (!isCurrent()) throw new Error('Subagent view changed');
      });
      if (!isCurrent()) return;
      setRun(detail);
      setLoadError(null);
    } catch (cause) {
      if (isCurrent()) setLoadError(isRemoteSubagentControlUpdateRequired(cause) ? 'upgrade' : 'failed');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [invoke, target]);

  useEffect(() => {
    scope.current++;
    alive.current = visible;
    if (!visible) return () => { alive.current = false; scope.current++; };
    setLoading(true);
    // Chained reads keep one request in flight and stop when the sheet closes.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      await read();
      if (!cancelled) timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      alive.current = false;
      scope.current++;
    };
  }, [visible, target.deviceId, target.sessionId, target.runIdOrAlias, accountGeneration, read]);

  const child = run ? currentChild(run, selectedChildId) : undefined;
  const actions = run ? piSubagentAvailableActions(run, child, parentIsPi) : null;
  const draftKey = child?.id ?? 'all';
  const draft = drafts[draftKey] ?? '';
  const send = async (action: PiSubagentControlAction) => {
    if (!run || busyRef.current || !actions) return;
    if ((action === 'steer' && !actions.steer)
      || (action === 'follow_up' && !actions.followUp)
      || (action === 'resume' && !actions.resume)
      || (action === 'stop' && !actions.stop)) return;
    const message = action === 'stop' ? undefined : draft.trim();
    if (action !== 'stop' && !message) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const generation = scope.current;
    const isCurrent = () => alive.current && scope.current === generation;
    try {
      const ok = await controlPiSubagent(invoke, target, run, action, message, child?.id, () => {
        if (!isCurrent()) throw new Error('Subagent view changed');
      });
      if (!isCurrent()) return;
      if (!ok) {
        setError('failed');
        return;
      }
      if (action !== 'stop') setDrafts(current => ({ ...current, [draftKey]: '' }));
      // No optimistic stopped status: the data-owning device supplies the next state.
      await read();
    } catch (cause) {
      if (isCurrent()) setError(isRemoteSubagentControlUpdateRequired(cause) ? 'upgrade' : 'failed');
    } finally {
      busyRef.current = false;
      if (isCurrent()) setBusy(false);
    }
  };

  const childOptions = run?.children ?? [];
  return <CompanionSheet visible={visible} onClose={onClose} onClosed={onClosed}
    preventDismiss={busy} initialSnap="full" title={run?.title?.trim() || t('message.piSubagentControl.title')}
    testID="piSubagent.sheet">
    <View style={styles.body}>
      {loading && !run ? <Text style={styles.note}>{t('message.piSubagentControl.loading')}</Text> : null}
      {!loading && !run && !loadError ? <Text style={styles.note}>{t('message.piSubagentControl.unavailable')}</Text> : null}
      {loadError && !run ? <ErrorNotice message={t(loadError === 'upgrade'
        ? 'message.piSubagentControl.upgrade' : 'message.piSubagentControl.loadFailed')}
        actions={<MainWindowActionButton action={{ label: t('chat.retry'), onPress: () => void read() }} />} /> : null}
      {run ? <>
        <Text style={styles.note}>{t(`message.renderer.status${run.status[0].toUpperCase()}${run.status.slice(1)}`)}</Text>
        {childOptions.length > 1 ? <View style={styles.children}>
          <ChildChoice label={t('message.piSubagentControl.overview')} selected={!child} onPress={() => setSelectedChildId(null)} />
          {childOptions.map((option, index) => <ChildChoice key={option.id}
            label={option.title || option.role || `${index + 1}`}
            selected={child?.id === option.id}
            onPress={() => setSelectedChildId(option.id)} />)}
        </View> : null}
        {child ? <Text style={styles.note}>{t(`message.piSubagentControl.status.${child.status}`)}</Text> : null}
        {child?.output || run.returnedResult ? <Text selectable style={styles.result}>{child?.output ?? run.returnedResult}</Text> : null}
        {actions?.followUp || actions?.resume ? <>
          <TextInput accessibilityLabel={t('message.piSubagentControl.message')}
            multiline maxLength={32_000} value={draft}
            onChangeText={value => setDrafts(current => ({ ...current, [draftKey]: value }))}
            placeholder={t(actions.resume ? 'message.piSubagentControl.resumeHint' : 'message.piSubagentControl.followUpHint')}
            style={styles.input} testID="piSubagent.draft" />
          <View style={styles.buttons}>
            {actions.resume ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.resume'), disabled: !draft.trim() || busy,
              busy, onPress: () => void send('resume'), testID: 'piSubagent.resume' }} /> : <>
              <MainWindowActionButton action={{ label: t('message.piSubagentControl.followUp'), disabled: !draft.trim() || busy,
                busy, onPress: () => void send('follow_up'), testID: 'piSubagent.followUp' }} />
              {actions.steer ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.steer'), disabled: !draft.trim() || busy,
                busy, onPress: () => void send('steer'), testID: 'piSubagent.steer' }} /> : null}
            </>}
          </View>
        </> : null}
        {actions?.stop ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.stop'), tone: 'danger', disabled: busy,
          busy, onPress: () => void send('stop'), testID: 'piSubagent.stop' }} /> : null}
        {error ? <ErrorNotice message={t(error === 'upgrade'
          ? 'message.piSubagentControl.upgrade' : 'message.piSubagentControl.controlFailed')} /> : null}
        {loadError ? <Text style={styles.note}>{t('message.piSubagentControl.refreshFailed')}</Text> : null}
      </> : null}
    </View>
  </CompanionSheet>;
}

function ChildChoice({ label, selected, onPress }: { label: string; selected: boolean; onPress(): void }) {
  const styles = useThemedStyles(makeStyles);
  return <Pressable accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} onPress={onPress} testID="piSubagent.child"
    style={[styles.childChoice, selected && styles.childChoiceSelected]}>
    <Text numberOfLines={1} style={styles.childChoiceText}>{label}</Text>
  </Pressable>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  body: { gap: spacing.md, paddingVertical: spacing.md },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  result: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textPrimary },
  children: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  childChoice: { minHeight: 44, maxWidth: '100%', justifyContent: 'center', paddingHorizontal: spacing.md,
    borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceElevated },
  childChoiceSelected: { backgroundColor: colors.surfaceChip },
  childChoiceText: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium, color: colors.textPrimary },
  input: { minHeight: 88, maxHeight: 180, padding: spacing.md, textAlignVertical: 'top',
    borderRadius: radius.container, borderWidth: 1, borderColor: colors.border,
    backgroundColor: colors.surfaceElevated, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
