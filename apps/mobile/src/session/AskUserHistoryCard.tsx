import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Check } from 'lucide-react-native';
import {
  answerKey,
  askQuestionOptions,
  encodeMultiSelectAnswer,
  parseRecommendedOptionLabel,
  presentAskAnswerItem,
  type AskQuestion,
  type AskQuestionContextMessage,
  type AskQuestionContextTarget,
  type AskUserCardClassification,
  type AskUserFollowUpEntry,
} from '@cindy/maker-shared/interaction';
import { parseToolResultPayload } from '@cindy/maker-shared';
import { Text, TextInput } from '@/components/AppText';
import { AskOptionTitle, makeAskOptionRecommendationStyles } from './AskOptionRecommendation';
import type { RemoteMessage } from '@/session/types';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export interface AskUserFollowUpSubmission {
  requestId?: string;
  questions: AskQuestion[];
  answers: Record<string, string>;
}

function readMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

function readAskUserRequestId(content: unknown): string | undefined {
  let obj: unknown = content;
  if (typeof content === 'string') {
    try {
      obj = JSON.parse(content);
    } catch {
      return undefined;
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const reqId = (obj as { requestId?: unknown }).requestId;
    if (typeof reqId === 'string' && reqId.trim()) return reqId.trim();
  }
  return undefined;
}

/** Project Mobile RemoteMessages into lightweight context descriptors for source-jump links. */
export function toMobileAskQuestionContextMessages(
  messages: readonly RemoteMessage[],
): AskQuestionContextMessage[] {
  return messages.map((msg) => {
    const clientId = msg.clientId || msg.id;
    if (msg.role === 'tool_result') {
      const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      const payload = parseToolResultPayload(raw);
      const imageRefs: string[] = [];
      if (payload && payload._xdt_render_image !== false) {
        if (Array.isArray(payload.xdt_media_produced)) {
          for (const url of payload.xdt_media_produced) {
            if (typeof url === 'string' && url.trim()) imageRefs.push(url.trim());
          }
        }
        const processMedia = (payload as { cindy_process_media?: unknown }).cindy_process_media;
        if (Array.isArray(processMedia)) {
          for (const entry of processMedia) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as { kind?: unknown; url?: unknown };
            if (rec.kind === 'image' && typeof rec.url === 'string' && rec.url.trim()) {
              imageRefs.push(rec.url.trim());
            }
          }
        }
      }
      return {
        clientId,
        id: msg.id,
        role: msg.role,
        ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
        hasImage: imageRefs.length > 0,
        ...(imageRefs.length > 0 ? { imageRefs } : {}),
      };
    }
    return {
      clientId,
      id: msg.id,
      role: msg.role,
      ...(msg.role === 'assistant' ? { text: readMessageContentText(msg.content) } : {}),
      ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
      ...(msg.role === 'ask_user' ? { askUserRequestId: readAskUserRequestId(msg.content) } : {}),
    };
  });
}

interface AskUserHistoryCardProps {
  requestId?: string;
  classification: AskUserCardClassification;
  followUpEntry?: AskUserFollowUpEntry | null;
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?: (clientId: string) => void;
  onFollowUp?: (submission: AskUserFollowUpSubmission) => Promise<boolean> | boolean | void;
}

export function AskUserHistoryCard({
  requestId,
  classification,
  followUpEntry,
  sourceContextTarget,
  onJumpToMessage,
  onFollowUp,
}: AskUserHistoryCardProps) {
  const styles = useThemedStyles(makeStyles);
  const recommendationStyles = useThemedStyles(makeAskOptionRecommendationStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string>>({});
  const [multiSelections, setMultiSelections] = useState<Record<string, string[]>>({});
  const [customTexts, setCustomTexts] = useState<Record<string, string>>({});

  if (classification.items.length === 0) return null;

  const allowFollowUp = Boolean(onFollowUp) && classification.canFollowUp;

  const collaboratorLabel =
    classification.answeredCount > 0 && classification.answeredBy?.kind === 'shared_member'
      ? classification.answeredBy.displayName
        ? t('interaction.panel.answeredByCollaboratorNamed', {
            name: classification.answeredBy.displayName,
          })
        : t('interaction.panel.answeredByCollaborator')
      : classification.answeredCount > 0 && classification.answeredBy?.kind === 'owner'
        ? t('interaction.panel.answeredByOwner')
        : null;

  const partialLabel =
    classification.kind === 'partial'
      ? t('interaction.panel.partiallyAnswered', {
          answered: classification.answeredCount,
          total: classification.items.length,
        })
      : null;

  const buildAnswers = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const q of classification.unansweredQuestions) {
      const k = answerKey(q);
      const opts = askQuestionOptions(q);
      if (q.multiSelect) {
        const selected = new Set(multiSelections[k] ?? []);
        const custom = (customTexts[k] ?? '').trim();
        if (selected.size > 0 || custom) {
          out[k] = encodeMultiSelectAnswer(opts, selected, custom);
        }
      } else {
        const custom = (customTexts[k] ?? '').trim();
        const chosen = draftAnswers[k] ?? '';
        const value = custom || chosen;
        if (value) out[k] = value;
      }
    }
    return out;
  };

  const hasDraft = Object.keys(buildAnswers()).length > 0;

  const submitFollowUp = async () => {
    if (!onFollowUp || submitting) return;
    const answers = buildAnswers();
    const answeredQuestions = classification.unansweredQuestions.filter((q) => Boolean(answers[answerKey(q)]?.trim()));
    if (!answeredQuestions.length) return;
    setSubmitting(true);
    try {
      const accepted = await onFollowUp({ requestId, questions: answeredQuestions, answers });
      if (accepted !== false) {
        setFollowUpOpen(false);
        setDraftAnswers({});
        setMultiSelections({});
        setCustomTexts({});
      }
    } finally {
      setSubmitting(false);
    }
  };

  const showSourceLink = Boolean(sourceContextTarget && sourceContextTarget.kind === 'image' && onJumpToMessage);
  const hasHeaderBadges = Boolean(collaboratorLabel || partialLabel || followUpEntry || showSourceLink);
  const inlineFirstFollowUp = !hasHeaderBadges && allowFollowUp && classification.items.length > 0;

  const followUpToggle = allowFollowUp ? (
    <Pressable
      accessibilityRole="button"
      hitSlop={4}
      onPress={() => setFollowUpOpen((open) => !open)}
      style={({ pressed }) => [
        followUpEntry ? styles.followUpToggleQuiet : styles.followUpToggle,
        pressed && styles.pressed,
      ]}
      testID="message.askUserCard.followUpToggle"
    >
      <Text style={followUpEntry ? styles.followUpToggleQuietText : styles.followUpToggleText}>
        {followUpOpen
          ? t('interaction.panel.cancelFollowUp')
          : followUpEntry
            ? t('interaction.panel.addFollowUp')
            : t('interaction.panel.answerAsFollowUp')}
      </Text>
    </Pressable>
  ) : null;

  return (
    <View style={styles.card} testID="message.askUserCard">
      {(hasHeaderBadges || (allowFollowUp && !inlineFirstFollowUp)) ? (
        <View style={[styles.headerRow, classification.items.length > 0 && styles.headerRowBorder]}>
          <View style={styles.badges}>
            {partialLabel ? (
              <View style={styles.partialPill} testID="message.askUserCard.partialBadge">
                <Text style={styles.partialPillText}>{partialLabel}</Text>
              </View>
            ) : null}
            {collaboratorLabel ? (
              <Text style={styles.metaText} testID="message.askUserCard.collaboratorBadge">
                {collaboratorLabel}
              </Text>
            ) : null}
            {followUpEntry ? (
              followUpEntry.status === 'sent' && onJumpToMessage ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onJumpToMessage(followUpEntry.clientId)}
                  style={({ pressed }) => [styles.jumpPill, pressed && styles.pressed]}
                  testID="message.askUserCard.followUpStatusBadge"
                >
                  <Text style={styles.jumpPillText}>{t('interaction.panel.followedUpBelow')}</Text>
                  <ArrowUpRight color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                </Pressable>
              ) : (
                <View style={styles.partialPill} testID="message.askUserCard.followUpStatusBadge">
                  <Text style={styles.partialPillText}>
                    {followUpEntry.status === 'sending'
                      ? t('interaction.panel.followUpSending')
                      : t('interaction.panel.followedUpBelow')}
                  </Text>
                </View>
              )
            ) : null}
            {showSourceLink && sourceContextTarget && onJumpToMessage ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onJumpToMessage(sourceContextTarget.clientId)}
                style={({ pressed }) => [styles.jumpPill, pressed && styles.pressed]}
                testID="message.askUserCard.sourceJump"
              >
                <Text style={styles.jumpPillText}>{t('interaction.panel.jumpToSourceImages')}</Text>
                <ArrowUpRight color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              </Pressable>
            ) : null}
          </View>
          {followUpToggle}
        </View>
      ) : null}

      {classification.items.map((item, index) => {
        const options = askQuestionOptions(item.question);
        const showInlineToggleOnQuestion = inlineFirstFollowUp && index === 0 && Boolean(item.question.question);
        const showInlineToggleOnAnswer = inlineFirstFollowUp && index === 0 && !item.question.question;
        return (
          <View
            key={`${item.key}:${index}`}
            style={[styles.itemBlock, index > 0 && styles.itemDivider]}
            testID={`message.askUserCard.item.${index}`}
          >
            {item.question.question ? (
              <View style={styles.row}>
                <Text style={styles.prefix}>Q</Text>
                <View style={styles.rowBody}>
                  <Text selectable style={styles.questionText}>
                    {item.question.question}
                  </Text>
                </View>
                {showInlineToggleOnQuestion ? followUpToggle : null}
              </View>
            ) : null}

            <View style={styles.row}>
              <Text style={[styles.prefix, item.status === 'answered' && styles.answeredPrefix]}>
                {item.status === 'answered' ? '✓' : '–'}
              </Text>
              <View style={styles.rowBody}>
                {item.status === 'withdrawn' ? (
                  <Text selectable style={styles.mutedStatusText}>
                    {classification.withdrawalReason
                      ? `${t('interaction.panel.questionWithdrawn')} · ${classification.withdrawalReason}`
                      : t('interaction.panel.questionWithdrawn')}
                  </Text>
                ) : item.status === 'unanswered' ? (
                  <Text selectable style={styles.mutedStatusText}>
                    {t('interaction.panel.questionUnanswered')}
                  </Text>
                ) : item.status === 'skipped' ? (
                  <Text selectable style={styles.skippedText}>
                    {t('interaction.panel.questionSkipped')}
                  </Text>
                ) : (
                  item.answerItems.map((answer, ansIndex) => {
                    const { displayLabel, recommended } = presentAskAnswerItem(answer, options);
                    return recommended ? (
                      <View key={ansIndex} accessible accessibilityLabel={t('interaction.panel.recommendedOption', { label: displayLabel })}
                        style={[styles.recommendedAnswer, recommendationStyles.surface]}>
                        <AskOptionTitle displayLabel={displayLabel} recommended selectable style={styles.answerText} />
                      </View>
                    ) : <Text key={ansIndex} selectable style={styles.answerText}>{displayLabel}</Text>;
                  })
                )}
              </View>
              {showInlineToggleOnAnswer ? followUpToggle : null}
            </View>

            {followUpOpen && item.status === 'unanswered' ? (
              <View style={styles.followUpEditor} testID={`message.askUserCard.editor.${index}`}>
                {options.map((opt, optIdx) => {
                  const { displayLabel, recommended } = parseRecommendedOptionLabel(opt.label, opt.recommended);
                  const selected = item.question.multiSelect
                    ? (multiSelections[item.key] ?? []).includes(opt.label)
                    : draftAnswers[item.key] === opt.label && !(customTexts[item.key] ?? '').trim();
                  return (
                    <Pressable
                      key={`${opt.label}:${optIdx}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected, disabled: submitting }}
                      accessibilityLabel={recommended
                        ? [t('interaction.panel.recommendedOption', { label: displayLabel }), opt.description].filter(Boolean).join(' ')
                        : undefined}
                      disabled={submitting}
                      onPress={() => {
                        if (item.question.multiSelect) {
                          setMultiSelections((prev) => {
                            const next = new Set(prev[item.key] ?? []);
                            if (next.has(opt.label)) next.delete(opt.label);
                            else next.add(opt.label);
                            return { ...prev, [item.key]: [...next] };
                          });
                        } else {
                          setDraftAnswers((prev) => ({ ...prev, [item.key]: opt.label }));
                          setCustomTexts((prev) => ({ ...prev, [item.key]: '' }));
                        }
                      }}
                      style={({ pressed }) => [
                        styles.optionCard,
                        selected && styles.optionCardSelected,
                        recommended && recommendationStyles.surface,
                        recommended && selected && recommendationStyles.selected,
                        pressed && styles.pressed,
                      ]}
                    >
                      <View
                        style={[
                          styles.indicator,
                          item.question.multiSelect ? styles.indicatorSquare : styles.indicatorRound,
                          selected && styles.indicatorSelected,
                        ]}
                      >
                        {selected ? (
                          <Check color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />
                        ) : null}
                      </View>
                      <View style={styles.optionCopy}>
                        <AskOptionTitle displayLabel={displayLabel} recommended={recommended} style={styles.optionTitle} />
                        {opt.description ? <Text style={styles.optionDesc}>{opt.description}</Text> : null}
                      </View>
                    </Pressable>
                  );
                })}
                <TextInput
                  editable={!submitting}
                  onChangeText={(value) => {
                    setCustomTexts((prev) => ({ ...prev, [item.key]: value }));
                    if (!item.question.multiSelect && value.trim()) {
                      setDraftAnswers((prev) => {
                        const next = { ...prev };
                        delete next[item.key];
                        return next;
                      });
                    }
                  }}
                  placeholder={t('interaction.panel.answerInput')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID={`message.askUserCard.input.${index}`}
                  value={customTexts[item.key] ?? ''}
                />
              </View>
            ) : null}
          </View>
        );
      })}

      {followUpOpen && allowFollowUp ? (
        <View style={styles.followUpFooter}>
          <Text style={styles.disclaimer}>{t('interaction.panel.followUpDisclaimer')}</Text>
          <View style={styles.footerActions}>
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => setFollowUpOpen(false)}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryBtnText}>{t('interaction.panel.cancelFollowUp')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={submitting || !hasDraft}
              onPress={() => void submitFollowUp()}
              style={({ pressed }) => [
                styles.primaryBtn,
                (!hasDraft || submitting) && styles.primaryBtnDisabled,
                pressed && styles.pressed,
              ]}
              testID="message.askUserCard.followUpSubmit"
            >
              <Text style={[styles.primaryBtnText, (!hasDraft || submitting) && styles.primaryBtnTextDisabled]}>
                {t('interaction.panel.sendFollowUp')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    card: {
      gap: spacing.sm,
      width: '100%',
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    headerRowBorder: {
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingBottom: spacing.sm,
    },
    badges: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.xs,
      flex: 1,
      minWidth: 0,
    },
    partialPill: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    partialPillText: {
      color: colors.textSecondary,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.medium,
    },
    metaText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    followUpToggle: {
      borderColor: colors.borderStrong,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 32,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
    },
    followUpToggleText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    itemBlock: {
      gap: spacing.xs,
    },
    itemDivider: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingTop: spacing.sm,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
    },
    prefix: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      width: 14,
    },
    answeredPrefix: {
      color: colors.textPrimary,
    },
    rowBody: {
      flex: 1,
      minWidth: 0,
      gap: spacing.xs,
    },
    questionText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    answerText: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    recommendedAnswer: {
      borderRadius: radius.control,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    mutedStatusText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    skippedText: {
      color: colors.textTertiary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontStyle: 'italic',
    },
    followUpEditor: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      marginTop: spacing.xs,
      padding: spacing.sm,
    },
    optionCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 44,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
    },
    optionCardSelected: {
      backgroundColor: colors.surfaceChip,
      borderColor: colors.borderStrong,
    },
    indicator: {
      alignItems: 'center',
      borderColor: colors.borderStrong,
      borderWidth: 1.5,
      height: 18,
      justifyContent: 'center',
      width: 18,
    },
    indicatorRound: { borderRadius: radius.pill },
    indicatorSquare: { borderRadius: radius.micro },
    indicatorSelected: { backgroundColor: colors.cta, borderColor: colors.cta },
    optionCopy: { flex: 1, minWidth: 0 },
    optionTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    optionDesc: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    input: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      minHeight: 40,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    followUpFooter: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      paddingTop: spacing.sm,
    },
    disclaimer: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    footerActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
    },
    secondaryBtn: {
      borderColor: colors.borderStrong,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
    },
    secondaryBtnText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    primaryBtn: {
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
    },
    primaryBtnDisabled: {
      backgroundColor: colors.surfaceChip,
    },
    primaryBtnText: {
      color: colors.ctaText,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    primaryBtnTextDisabled: {
      color: colors.textTertiary,
    },
    jumpPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
    },
    jumpPillText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    followUpToggleQuiet: {
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      minHeight: 32,
      justifyContent: 'center',
    },
    followUpToggleQuietText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    pressed: { opacity: 0.75 },
  });
