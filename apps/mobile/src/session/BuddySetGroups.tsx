import { Fragment, useMemo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  partitionBuddyRoster,
  setBuddySetCollapsed,
  type BuddyRosterRow,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { DisclosureItem } from './listDisclosureTransition';
import { mobileBuddySetCopy } from './buddySetCopy';
import type { TeammateListEntry } from './TeammateList';
import { isCindyTeammate } from './teammateTaskSource';

interface RosterItem extends BuddyRosterRow {
  entry: TeammateListEntry;
  index: number;
}

export function toBuddySetRosterRow(entry: TeammateListEntry, cindyIds?: ReadonlySet<string>): BuddyRosterRow {
  const kind = entry.kind === 'group' ? 'group' : isCindyTeammate(entry.row.item.ref.id, cindyIds) ? 'device' : 'buddy';
  return { id: `${entry.kind}:${entry.row.key}`, kind };
}

export function BuddySetGroups({ entries, cindyIds, buddySets, onChange, onEditSet, renderRow, query, runDisclosure, prepareDisclosure, exitTailFrom, tailTestID }: {
  entries: readonly TeammateListEntry[];
  cindyIds?: ReadonlySet<string>;
  buddySets: BuddySetsState;
  onChange: (next: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => void;
  onEditSet: (buddySetId: string) => void;
  renderRow: (entry: TeammateListEntry, last: boolean) => React.ReactNode;
  query: string;
  runDisclosure(apply: () => void): void;
  prepareDisclosure(): void;
  exitTailFrom?: number;
  tailTestID?: string;
}) {
  const { t } = useTranslation();
  const copy = mobileBuddySetCopy(t);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const roster = useMemo<RosterItem[]>(() => entries.map((entry, index) => ({
    ...toBuddySetRosterRow(entry, cindyIds),
    entry,
    index,
  })), [entries, cindyIds]);
  const partition = useMemo(() => partitionBuddyRoster(roster, buddySets), [roster, buddySets]);

  const renderRows = (rows: RosterItem[], tailID?: string) => {
    const tailStart = exitTailFrom ?? Number.POSITIVE_INFINITY;
    const lastID = rows.length > 0 ? rows[rows.length - 1]!.id : null;
    const head = rows.filter((item) => item.index < tailStart);
    const tail = exitTailFrom === undefined ? [] : rows.filter((item) => item.index >= tailStart);
    return <>
      {head.map((item) => <Fragment key={item.id}>{renderRow(item.entry, item.id === lastID)}</Fragment>)}
      {tail.length > 0 ? <DisclosureItem exit testID={tailID}>
        {tail.map((item) => <Fragment key={item.id}>{renderRow(item.entry, item.id === lastID)}</Fragment>)}
      </DisclosureItem> : null}
    </>;
  };

  if (query.trim()) {
    return <>{roster.map((item, index) => <Fragment key={item.id}>{renderRow(item.entry, index === roster.length - 1)}</Fragment>)}</>;
  }
  if (buddySets.sets.length === 0) {
    return renderRows(partition.flat, tailTestID);
  }

  return <>
    {partition.groups.map(({ set, rows }) => {
      const collapsed = set.collapsed === true;
      const Chevron = collapsed ? ChevronRight : ChevronDown;
      return <View key={`buddy-set:${set.buddySetId}`} testID={`buddySet.${set.buddySetId}`}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}
          accessibilityState={{ expanded: !collapsed }}
          onPress={() => runDisclosure(() => onChange((current) => setBuddySetCollapsed(current, set.buddySetId, !collapsed)))}
          onPressIn={prepareDisclosure}
          onLongPress={() => onEditSet(set.buddySetId)}
          style={({ pressed }) => [styles.header, pressed && mobileInteractionStyles.pressed]}>
          <Chevron size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
          <Text numberOfLines={1} style={styles.title}>{set.name}</Text>
          <Text style={styles.count}>{set.buddyIds.length}</Text>
        </Pressable>
        {collapsed ? null : <DisclosureItem exit testID={`buddySet.${set.buddySetId}.body`}>
          <View style={styles.rows}>{renderRows(rows)}</View>
        </DisclosureItem>}
      </View>;
    })}
    {renderRows(partition.flat, tailTestID)}
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44,
    paddingHorizontal: spacing.lg, backgroundColor: colors.surface, borderRadius: radius.container },
  title: { flex: 1, color: colors.textSecondary, fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  count: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums'] },
  rows: {},
});
