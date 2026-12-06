import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, CircleAlert, RotateCw } from 'lucide-react-native';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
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
import type { MobileReleaseNotes } from './mobileReleaseNotes';
import type { NoticeLoadStatus } from './mobileUpdateNoticeStore';

const PREVIEW_SCROLL_MAX_HEIGHT = 240;
const NOTICE_SCROLL_MAX_HEIGHT = 360;

export interface MobileNoticeBodyProps {
  status: NoticeLoadStatus;
  notice: MobileReleaseNotes | null;
  fallbackNotes?: string;
  /** 仅在 `empty` / `error` 状态需要向用户展示明确空态或重试态时开启（如设置页更新日志）。 */
  showExplicitEmptyAndError?: boolean;
  onRetry?: () => void;
  /** 历史版本切换列表（降序）；长度 > 1 时渲染横向版本切换胶囊。 */
  versions?: readonly string[];
  selectedVersion?: string;
  versionDates?: Readonly<Record<string, string>>;
  onSelectVersion?: (version: string) => void;
  /** 下载/安装进行中时自动折叠为单行「更新内容 · 展开」，用户可随时点开阅读。 */
  collapsible?: boolean;
  collapsedByDefault?: boolean;
  /** 限制滚动区高度，确保底部操作按钮始终可达。 */
  compactMaxHeight?: boolean;
  /** 无结构化公告且无 fallbackNotes 时展示的简短说明（例如待更新弹窗默认文案）。 */
  defaultMessage?: string;
}

/**
 * 方案 A 共享移动端公告正文区域：
 * - 结构化渲染 `intro` + `topics` + `sections`；
 * - 支持历史版本切换（附带日期，提升可读性）；
 * - 支持 Android 下载态单行折叠/展开；
 * - 明确区分 loading / empty / error（带重试）与待更新纯文本降级。
 */
export function MobileNoticeBody({
  status,
  notice,
  fallbackNotes,
  showExplicitEmptyAndError = false,
  onRetry,
  versions,
  selectedVersion,
  versionDates,
  onSelectVersion,
  collapsible = false,
  collapsedByDefault = false,
  compactMaxHeight = false,
  defaultMessage,
}: MobileNoticeBodyProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [collapsed, setCollapsed] = useState(collapsedByDefault);

  useEffect(() => {
    setCollapsed(collapsedByDefault);
  }, [collapsedByDefault]);

  const cleanFallback = fallbackNotes?.trim() || '';
  const hasStructuredContent = Boolean(notice);
  const hasAnyRenderableNotes = hasStructuredContent || Boolean(cleanFallback);
  const showVersionSwitcher = Boolean(versions && versions.length > 1 && onSelectVersion);

  // 下载中自动折叠：只有在存在公告内容时才显示 1 行折叠条，避免空内容占行。
  if (collapsible && collapsed) {
    if (!hasAnyRenderableNotes) return null;
    const summaryText = notice?.intro
      || notice?.topics[0]?.title
      || cleanFallback;
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => setCollapsed(false)}
        style={({ pressed }) => [styles.collapsedBar, pressed && styles.pressed]}
        testID="update.notice.expandToggle"
      >
        <View style={styles.collapsedTextWrap}>
          <Text style={styles.collapsedLabel}>{t('update.android.notesLabel')}</Text>
          {summaryText ? (
            <Text numberOfLines={1} style={styles.collapsedSummary}>
              {summaryText}
            </Text>
          ) : null}
        </View>
        <View style={styles.collapsedAction}>
          <Text style={styles.collapsedActionText}>{t('update.notice.expand')}</Text>
          <ChevronDown color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        </View>
      </Pressable>
    );
  }

  return (
    <View style={styles.container}>
      {showVersionSwitcher && versions ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.versionTabsContent}
          style={styles.versionTabs}
          testID="update.notice.versionTabs"
        >
          {versions.map((ver) => {
            const active = ver === selectedVersion;
            const date = versionDates?.[ver];
            const label = date ? `v${ver} · ${date.slice(5)}` : `v${ver}`;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                key={ver}
                onPress={() => onSelectVersion?.(ver)}
                style={({ pressed }) => [
                  styles.versionChip,
                  active && styles.versionChipActive,
                  pressed && styles.pressed,
                ]}
                testID={`update.notice.version.${ver}`}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.versionChipText, active && styles.versionChipTextActive]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {collapsible && hasAnyRenderableNotes ? (
        <View style={styles.sectionHeaderRow}>
          <Text style={[styles.sectionLabel, styles.sectionLabelInline]}>{t('update.android.notesLabel')}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setCollapsed(true)}
            style={({ pressed }) => [styles.collapseTrigger, pressed && styles.pressed]}
            testID="update.notice.collapseToggle"
          >
            <Text style={styles.collapsedActionText}>{t('update.notice.collapse')}</Text>
            <ChevronUp color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
      ) : null}

      {status === 'loading' && !hasStructuredContent ? (
        cleanFallback ? (
          <View style={styles.fallbackWrap}>
            {!collapsible ? (
              <Text style={styles.sectionLabel}>{t('update.android.notesLabel')}</Text>
            ) : null}
            <ScrollView
              nestedScrollEnabled
              style={{ maxHeight: compactMaxHeight ? PREVIEW_SCROLL_MAX_HEIGHT : NOTICE_SCROLL_MAX_HEIGHT }}
            >
              <Text style={styles.fallbackText}>{cleanFallback}</Text>
            </ScrollView>
          </View>
        ) : showExplicitEmptyAndError ? (
          <View style={styles.statusBox} testID="update.notice.loading">
            <ActivityIndicator color={colors.textTertiary} size="small" />
            <Text style={styles.statusText}>{t('update.notice.loading')}</Text>
          </View>
        ) : defaultMessage ? (
          <Text style={styles.defaultMessage}>{defaultMessage}</Text>
        ) : null
      ) : null}

      {status === 'error' && showExplicitEmptyAndError && !hasStructuredContent ? (
        <View style={styles.errorBox} testID="update.notice.error">
          <View style={styles.errorHeader}>
            <CircleAlert color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            <Text style={styles.errorTitle}>{t('update.notice.loadFailedTitle')}</Text>
          </View>
          <Text style={styles.errorBody}>{t('update.notice.loadFailedBody')}</Text>
          {onRetry ? (
            <Pressable
              accessibilityRole="button"
              onPress={onRetry}
              style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              testID="update.notice.retry"
            >
              <RotateCw color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              <Text style={styles.retryButtonText}>{t('update.notice.retry')}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {status === 'empty' && showExplicitEmptyAndError && !hasStructuredContent ? (
        <View style={styles.statusBox} testID="update.notice.empty">
          <Text style={styles.statusText}>{t('update.notice.empty')}</Text>
        </View>
      ) : null}

      {hasStructuredContent && notice ? (
        <View style={styles.structuredWrap} testID="update.notice.structured">
          {!collapsible && !showExplicitEmptyAndError ? (
            <Text style={styles.sectionLabel}>{t('update.android.notesLabel')}</Text>
          ) : null}
          <ScrollView
            nestedScrollEnabled
            showsVerticalScrollIndicator
            style={{ maxHeight: compactMaxHeight ? PREVIEW_SCROLL_MAX_HEIGHT : NOTICE_SCROLL_MAX_HEIGHT }}
          >
            <View style={styles.structuredList}>
              {notice.intro ? (
                <Text style={styles.introText}>{notice.intro}</Text>
              ) : null}

              {notice.topics.map((topic, index) => (
                <View
                  key={topic.id ?? `${topic.title}-${index}`}
                  style={styles.topicCard}
                >
                  {topic.title ? (
                    <Text style={styles.topicTitle}>
                      {topic.emoji ? `${topic.emoji} ${topic.title}` : topic.title}
                    </Text>
                  ) : null}
                  {topic.text ? (
                    <Text style={styles.topicBody}>{topic.text}</Text>
                  ) : null}
                </View>
              ))}

              {notice.sections.map((section, sIdx) => (
                <View key={`${section.title}-${sIdx}`} style={styles.sectionBlock}>
                  {section.title ? (
                    <Text style={styles.sectionBlockTitle}>{section.title}</Text>
                  ) : null}
                  {section.items.map((group, gIdx) => (
                    <View key={`${group.name}-${gIdx}`} style={styles.sectionGroup}>
                      {group.name ? (
                        <Text style={styles.sectionGroupName}>{group.name}</Text>
                      ) : null}
                      {group.list.map((line, lIdx) => (
                        <View key={`${lIdx}-${line.slice(0, 12)}`} style={styles.bulletRow}>
                          <Text style={styles.bulletDot}>•</Text>
                          <Text style={styles.bulletText}>{line}</Text>
                        </View>
                      ))}
                    </View>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        </View>
      ) : null}

      {!hasStructuredContent && status !== 'loading' && !showExplicitEmptyAndError ? (
        cleanFallback ? (
          <View style={styles.fallbackWrap} testID="update.notice.fallback">
            {!collapsible ? (
              <Text style={styles.sectionLabel}>{t('update.android.notesLabel')}</Text>
            ) : null}
            <ScrollView
              nestedScrollEnabled
              style={{ maxHeight: compactMaxHeight ? PREVIEW_SCROLL_MAX_HEIGHT : NOTICE_SCROLL_MAX_HEIGHT }}
            >
              <Text style={styles.fallbackText}>{cleanFallback}</Text>
            </ScrollView>
          </View>
        ) : defaultMessage ? (
          <Text style={styles.defaultMessage}>{defaultMessage}</Text>
        ) : null
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    marginTop: spacing.lg,
  },
  versionTabs: {
    marginBottom: spacing.md,
  },
  versionTabsContent: {
    gap: spacing.xs,
  },
  versionChip: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  versionChipActive: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  versionChipText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  versionChipTextActive: {
    color: colors.ctaText,
  },
  sectionHeaderRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  sectionLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
    marginBottom: spacing.xs,
  },
  sectionLabelInline: {
    marginBottom: 0,
  },
  collapseTrigger: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    paddingVertical: spacing.xs / 2,
  },
  collapsedBar: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  collapsedTextWrap: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
  },
  collapsedLabel: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
  },
  collapsedSummary: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  collapsedAction: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs / 2,
  },
  collapsedActionText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  structuredWrap: {
    gap: spacing.xs,
  },
  structuredList: {
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  introText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
  },
  topicCard: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    padding: spacing.md,
  },
  topicTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.bodySmall,
  },
  topicBody: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
  },
  sectionBlock: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    padding: spacing.md,
  },
  sectionBlockTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
  },
  sectionGroup: {
    gap: spacing.xs / 2,
    marginTop: spacing.xs / 2,
  },
  sectionGroupName: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  bulletRow: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  bulletDot: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
  },
  bulletText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
  },
  fallbackWrap: {
    gap: spacing.xs,
  },
  fallbackText: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
  defaultMessage: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
  statusBox: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 72,
    paddingVertical: spacing.lg,
  },
  statusText: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  errorBox: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    padding: spacing.md,
  },
  errorHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  errorTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
  errorBody: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  retryButton: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.xs,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  retryButtonText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  pressed: {
    opacity: 0.72,
  },
});
