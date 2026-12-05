/**
 * A message another agent sent into this task (Orca Lead / Worker reports), on the reply side:
 * one sender row (icon + role), a thin rail from the icon down the body, and the body in reply
 * Markdown. A body taller than about five lines folds with a soft fade until the sender row or the
 * chevron under it is tapped; a short one shows whole with no expand control. Same rules as
 * Desktop `AgentMessage` (docs/product-rules/message-source.md).
 */
import { useCallback, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Bot, ChevronDown, Crown, Forward, TriangleAlert, Zap } from 'lucide-react-native';
import type { TFunction } from 'i18next';
import type { MessageSender, MessageSenderDisplay } from '@cindy/maker-shared/message-sender';

import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { ScrollFade } from '@/components/ScrollOverflow';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { useWallpaper } from '@/theme/wallpaper';
import { useFoldableExpandedState } from '@/session/expandedBlockMemory';
import { useRowStateHook } from '@/session/listRowState';

/** Lines of reply text a folded body keeps. */
export const AGENT_MESSAGE_FOLDED_LINES = 5;
const ROW_HEIGHT = 24;
/** 44pt touch target around the 24pt sender row, without making the row taller. */
const ROW_HIT_SLOP = { top: 10, bottom: 10, left: 4, right: 4 } as const;
const GLYPH_BOX = 16;

export function agentSenderName(sender: MessageSender, t: TFunction): string {
  if (sender.kind === 'lead') return t('interaction.collab.sender.lead');
  if (sender.kind === 'worker') return sender.role ?? t('interaction.collab.sender.worker');
  if (sender.kind === 'workers') return t('interaction.collab.sender.workers', { count: sender.count });
  return [sender.buddyName, sender.title].filter(Boolean).join(' · ') || t('interaction.collab.sender.task');
}

export function AgentMessageView({
  sender,
  display,
  blockKey,
  bodyLineHeight,
  onOpen,
  renderBody,
}: {
  sender: MessageSender;
  display: MessageSenderDisplay;
  /** Stable per message: the expanded state survives list recycling and re-grouping. */
  blockKey: string;
  /** The reply text's line height (follows the reading size). */
  bodyLineHeight: number;
  /** Opens the sender's task; absent when the host gave no sender task. */
  onOpen?: () => void;
  renderBody: (text: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { selected: wallpaper } = useWallpaper();
  const useRowState = useRowStateHook();
  const [expanded, toggle] = useFoldableExpandedState(`agent-message-${blockKey}`, false);
  const [measured, setMeasured] = useRowState<{ key: string; height: number }>({ key: '', height: 0 });
  const foldHeight = Math.ceil(bodyLineHeight * AGENT_MESSAGE_FOLDED_LINES);
  const contentHeight = measured.key === blockKey ? measured.height : 0;
  const overflowing = contentHeight > foldHeight + 1;
  const foldable = expanded || overflowing;
  const cut = !expanded && overflowing;
  const failed = display.autoReport === 'failed';
  // The body's natural height. A plain child View under the folded maxHeight is clamped to that height by Yoga
  // on device, so it can never report more than the fold; a ScrollView's content container is unconstrained
  // vertically and reports the real height through onContentSizeChange (iPhone acceptance, 2026-12-04).
  const onContentSizeChange = useCallback((_width: number, rawHeight: number) => {
    const height = Math.ceil(rawHeight);
    setMeasured((current) => current.key === blockKey && current.height === height ? current : { key: blockKey, height });
  }, [blockKey, setMeasured]);

  const name = agentSenderName(sender, t);
  const Glyph = sender.kind === 'lead' ? Crown : sender.kind === 'task' ? Forward : Bot;
  const accent = failed ? colors.statusError : colors.textTertiary;
  const autoLabel = failed
    ? t('interaction.collab.sender.autoFailed')
    : display.autoReport === 'done' ? t('interaction.collab.sender.autoDone') : null;
  const toggleLabel = t(expanded ? 'interaction.collab.sender.collapse' : 'interaction.collab.sender.expand');
  const head = (
    <>
      <View style={styles.glyph}>
        <Glyph color={accent} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      </View>
      <Text style={styles.name} numberOfLines={1}>{name}</Text>
    </>
  );

  return (
    <View style={styles.root} testID={`message.agentMessage.${sender.kind}`}>
      <View style={styles.head}>
        {foldable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={name}
            accessibilityHint={toggleLabel}
            accessibilityState={{ expanded }}
            hitSlop={ROW_HIT_SLOP}
            onPress={toggle}
            style={({ pressed }) => [styles.who, pressed && mobileInteractionStyles.pressed]}
            testID="message.agentMessage.toggle"
          >
            {head}
            <View style={expanded ? styles.chevronOpen : undefined}>
              <ChevronDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </View>
          </Pressable>
        ) : (
          <View style={styles.who}>{head}</View>
        )}
        {autoLabel ? (
          <View accessible accessibilityRole="image" accessibilityLabel={autoLabel} style={styles.iconSlot}
            testID={`message.agentMessage.auto.${display.autoReport}`}>
            {failed
              ? <TriangleAlert color={accent} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              : <Zap color={accent} size={iconSize.xs} strokeWidth={iconStroke.regular} />}
          </View>
        ) : null}
        {onOpen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('interaction.collab.sender.openTask')}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            onPress={onOpen}
            style={({ pressed }) => [styles.iconSlot, pressed && mobileInteractionStyles.pressed]}
            testID="message.agentMessage.open"
          >
            <ArrowUpRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : null}
      </View>
      <View style={styles.railColumn}>
        <View pointerEvents="none" style={[styles.rail, { backgroundColor: failed ? colors.statusError : colors.border }]}
          testID="message.agentMessage.rail" />
        <View style={styles.bodyFrame}>
          {/* Never scrolls: it only clips the folded body and measures the whole one. Keyed by the message so a
              recycled row remounts and reports its own content size even when the height happens to match. */}
          <ScrollView
            key={blockKey}
            scrollEnabled={false}
            bounces={false}
            showsVerticalScrollIndicator={false}
            showsHorizontalScrollIndicator={false}
            onContentSizeChange={onContentSizeChange}
            style={[styles.bodyScroll, !expanded && { maxHeight: foldHeight }]}
            testID={cut ? 'message.agentMessage.body.folded' : 'message.agentMessage.body'}
          >
            {display.text ? renderBody(display.text) : null}
          </ScrollView>
          {cut && !wallpaper ? <ScrollFade color={colors.surface} height={Math.round(bodyLineHeight * 1.5)} /> : null}
        </View>
        {cut ? (
          <Pressable
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            onPress={toggle}
            style={({ pressed }) => [styles.more, pressed && mobileInteractionStyles.pressed]}
            testID="message.agentMessage.more"
          >
            <ChevronDown color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: { alignSelf: 'stretch', gap: spacing.xs },
    head: { flexDirection: 'row', alignItems: 'center', minHeight: ROW_HEIGHT, gap: 2, alignSelf: 'flex-start', maxWidth: '100%' },
    who: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: ROW_HEIGHT, flexShrink: 1 },
    glyph: { width: GLYPH_BOX, height: GLYPH_BOX, alignItems: 'center', justifyContent: 'center' },
    name: {
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.textSecondary,
    },
    chevronOpen: { transform: [{ rotate: '180deg' }] },
    iconSlot: { width: ROW_HEIGHT, height: ROW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
    railColumn: { position: 'relative', paddingLeft: 22 },
    bodyFrame: { position: 'relative' },
    bodyScroll: { flexGrow: 0, flexShrink: 0 },
    rail: { position: 'absolute', left: GLYPH_BOX / 2 - 0.5, top: 0, bottom: spacing.xs / 2, width: 1 },
    more: { width: ROW_HEIGHT, height: ROW_HEIGHT, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  });
}
