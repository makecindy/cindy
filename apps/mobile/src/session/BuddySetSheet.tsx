import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Check, Trash2 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  BUDDY_SET_LIMIT,
  buddySetMemberOptions,
  createBuddySet,
  deleteBuddySet,
  reconcileBuddySetMembers,
  renameBuddySet,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';
import { Text, TextInput } from '@/components/AppText';
import { FormSheet } from './FormSheet';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { mobileBuddySetCopy, type BuddySetCandidate } from './buddySetCopy';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';

export function BuddySetSheet({ visible, buddySetId, buddySets, getCandidates, onChange, onClose }: {
  visible: boolean;
  buddySetId: string | null;
  buddySets: BuddySetsState;
  getCandidates: () => readonly BuddySetCandidate[];
  onChange: (next: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => BuddySetsState | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const copy = mobileBuddySetCopy(t);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const current = buddySets.sets.find((set) => set.buddySetId === buddySetId) ?? null;
  const editing = buddySetId !== null;
  const editTargetMissing = editing && current === null;
  const open = visible && !editTargetMissing;
  const [name, setName] = useState('');
  const [memberEdits, setMemberEdits] = useState(() => new Map<string, boolean>());
  const [saveError, setSaveError] = useState<'members' | 'save' | null>(null);
  const submitted = useRef(false);

  useEffect(() => {
    if (!open) return;
    submitted.current = false;
    setName(current?.name ?? '');
    setMemberEdits(new Map());
    setSaveError(null);
  }, [open, current?.buddySetId]);
  useEffect(() => {
    if (visible && editTargetMissing) onClose();
  }, [editTargetMissing, onClose, visible]);

  const atLimit = !buddySetId && buddySets.sets.length >= BUDDY_SET_LIMIT;
  const error = atLimit ? copy.limitReached : saveError === 'members' ? copy.memberLimitReached : saveError ? copy.saveFailed : null;
  const save = () => {
    if (submitted.current || !open) return;
    const trimmed = name.trim();
    if (!trimmed || atLimit) return;
    submitted.current = true;
    const newId = `buddy-set-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const targetId = buddySetId ?? newId;
    const available = new Set(getCandidates().map((candidate) => candidate.id));
    const edits = [...memberEdits].filter(([id, checked]) => !checked || available.has(id));
    const affectedIds = edits.map(([id]) => id);
    const selectedIds = edits.flatMap(([id, checked]) => checked ? [id] : []);
    let memberLimitReached = false;
    const updated = onChange((state) => {
      const next = buddySetId
        ? renameBuddySet(state, buddySetId, trimmed)
        : createBuddySet(state, newId, trimmed);
      if (!buddySetId && next === state) return state;
      const reconciled = reconcileBuddySetMembers(next, targetId, affectedIds, selectedIds);
      memberLimitReached = reconciled === null;
      return reconciled ?? state;
    });
    const savedSet = updated?.sets.find((set) => set.buddySetId === targetId);
    if (editing && updated && !savedSet) {
      onClose();
      return;
    }
    if (memberLimitReached || savedSet?.name !== trimmed) {
      submitted.current = false;
      setSaveError(memberLimitReached ? 'members' : 'save');
      return;
    }
    onClose();
  };

  const toggle = (id: string) => {
    setSaveError(null);
    const member = current?.buddyIds.includes(id) ?? false;
    setMemberEdits((previous) => {
      const next = new Map(previous);
      const checked = !(previous.get(id) ?? member);
      if (checked === member) next.delete(id);
      else next.set(id, checked);
      return next;
    });
  };

  const remove = () => {
    if (submitted.current || !open) return;
    submitted.current = true;
    if (buddySetId) onChange((state) => deleteBuddySet(state, buddySetId));
    onClose();
  };

  return <FormSheet visible={open} title={editing ? copy.renameTitle : copy.createTitle} onClose={onClose}
    leadingAction={{ label: copy.close, onPress: onClose, testID: 'buddySet.cancel' }}
    trailingAction={{ label: copy.save, disabled: !open || !name.trim() || atLimit, onPress: save, testID: 'buddySet.save' }}
    testID="buddySet.sheet">
    {error ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
    <ScrollView style={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.field}>
        <Text style={styles.label}>{copy.nameLabel}</Text>
        <TextInput accessibilityLabel={copy.nameLabel} value={name} maxLength={80} placeholder={copy.namePlaceholder}
          placeholderTextColor={colors.textPlaceholder} onChangeText={setName}
          style={styles.input} testID="buddySet.name" />
      </View>
      <View style={styles.field}>
        <Text style={styles.label}>{copy.membersLabel}</Text>
        <BuddySetMemberRows getCandidates={getCandidates} buddyIds={current?.buddyIds}
          edits={memberEdits} onToggle={toggle} styles={styles} />
      </View>
      {current ? <Pressable accessibilityRole="button" disabled={!visible} onPress={remove}
        style={({ pressed }) => [styles.deleteRow, pressed && mobileInteractionStyles.pressed]} testID="buddySet.delete">
        <Trash2 size={iconSize.sm} color={colors.destructive} strokeWidth={iconStroke.regular} />
        <Text style={styles.deleteText}>{copy.delete}</Text>
      </Pressable> : null}
    </ScrollView>
  </FormSheet>;
}

function BuddySetMemberRows({ getCandidates, buddyIds, edits, onToggle, styles }: {
  getCandidates: () => readonly BuddySetCandidate[];
  buddyIds?: readonly string[];
  edits: ReadonlyMap<string, boolean>;
  onToggle: (id: string) => void;
  styles: ReturnType<typeof makeStyles>;
}) {
  const { t } = useTranslation();
  const candidates = useMemo(() => buddySetMemberOptions(getCandidates(), buddyIds ?? [],
    (index) => t('devices.companions.buddySets.unavailableMember', { index })), [getCandidates, buddyIds, t]);
  const { colors } = useTheme();
  return <View style={styles.group}>
    {candidates.map((candidate, index) => {
      const checked = edits.get(candidate.id) ?? buddyIds?.includes(candidate.id) ?? false;
      const label = [candidate.name, candidate.device].filter(Boolean).join(' · ');
      return <Pressable key={candidate.id} accessibilityRole="checkbox" accessibilityLabel={label}
        accessibilityState={{ checked }} onPress={() => onToggle(candidate.id)}
        style={({ pressed }) => [styles.row, index === candidates.length - 1 && styles.lastRow, pressed && mobileInteractionStyles.pressed]}
        testID={`buddySet.member.${candidate.id}`}>
        <View style={styles.rowCopy}>
          <Text numberOfLines={1} style={styles.rowTitle}>{candidate.name}</Text>
          {candidate.device ? <Text numberOfLines={1} testID={`buddySet.memberDevice.${candidate.id}`}
            style={styles.rowDevice}>{candidate.device}</Text> : null}
        </View>
        <View style={[styles.check, checked && styles.checked, candidate.device ? styles.checkTop : undefined]}>
          {checked ? <Check size={iconSize.xs} color={colors.ctaText} strokeWidth={iconStroke.bold} /> : null}
        </View>
      </Pressable>;
    })}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl },
  field: { marginBottom: spacing.lg, gap: spacing.sm },
  label: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  error: { color: colors.destructive, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    marginHorizontal: spacing.lg, marginBottom: spacing.sm },
  input: { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.container, paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm, color: colors.textPrimary, backgroundColor: colors.surface, fontSize: typeScale.body },
  group: { borderRadius: radius.container, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 44, paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm, backgroundColor: colors.surface },
  lastRow: { borderBottomWidth: 0 },
  rowCopy: { flex: 1 },
  rowTitle: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  rowDevice: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular },
  check: { width: 20, height: 20, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.borderStrong,
    alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
  checkTop: { alignSelf: 'flex-start' },
  checked: { backgroundColor: colors.cta, borderColor: colors.cta },
  deleteRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingVertical: spacing.sm },
  deleteText: { color: colors.destructive, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
});
