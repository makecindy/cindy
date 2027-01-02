import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { Check, Search, Square, Volume2 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text, TextInput } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from '@/session/contextSheetModel';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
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
import type { VoiceChoice, VoicePreviewSelection } from './mobileVoiceSettingsModel';
import { useVoicePreview, type VoicePreviewFailure } from './useVoicePreview';
import { voiceChoiceListItems, type VoiceChoiceSection } from './voiceChoiceList';

const SEARCH_THRESHOLD = 10;
const PREVIEW_FAILURES = {
  busy: 'settings.voice.previewBusy',
  quota: 'settings.voice.previewQuota',
  failed: 'settings.voice.previewFailed',
} as const satisfies Record<VoicePreviewFailure, string>;

export interface VoiceChoiceSheetContent {
  id: string;
  title: string;
  sections: readonly VoiceChoiceSection[];
  selectedId: string | null;
  footer?: string;
  note?: string;
  preview?: { deviceId: string; selectionFor(id: string): VoicePreviewSelection | null };
  loading?: boolean;
  searchable?: boolean;
  acceptsCustomId?: boolean;
  onSelect(id: string): void;
}

export function VoiceChoiceSheet({
  content,
  onClose,
  onClosed,
  visible,
}: {
  content: VoiceChoiceSheetContent | null;
  onClose(): void;
  onClosed(): void;
  visible: boolean;
}) {
  return (
    <SheetModal
      backdropTestID="settings.voice.sheet.backdrop"
      keyboardAvoiding
      keyboardAvoidingBehavior="padding"
      nativePresentation
      onBackdropPress={onClose}
      onClosed={onClosed}
      onRequestClose={onClose}
      visible={visible}
    >
      {content ? (
        <VoiceChoiceSurface content={content} key={content.id} onClose={onClose} onDone={onClose} visible={visible} />
      ) : null}
    </SheetModal>
  );
}

export function VoiceChoiceSurface({ content, onBack, onClose, onDone, visible }: {
  content: VoiceChoiceSheetContent;
  onBack?(): void;
  onClose(): void;
  onDone(): void;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }),
    [height, insets.top],
  );
  const { acceptsCustomId = false, sections, selectedId } = content;
  const total = sections.reduce((count, section) => count + section.choices.length, 0);
  const searchable = acceptsCustomId || Boolean(content.searchable && total > SEARCH_THRESHOLD);
  const [snap, setSnap] = useState<ContextSheetSnap>(total > SEARCH_THRESHOLD ? 'full' : 'half');
  const [query, setQuery] = useState('');
  const [pinnedId] = useState(selectedId);
  const items = useMemo(
    () => voiceChoiceListItems(sections, query, pinnedId, acceptsCustomId),
    [acceptsCustomId, pinnedId, query, sections],
  );
  const placeholder = t(
    !acceptsCustomId
      ? 'settings.voice.searchVoice'
      : total > 0
        ? 'settings.voice.searchVoiceOrId'
        : 'settings.voice.enterVoiceId',
  );
  const { preview } = content;
  const { start: startPreview, state: previewing, stop: stopPreview } = useVoicePreview(preview?.deviceId);
  const previewable = visible && preview !== undefined;
  useEffect(() => {
    if (!previewable) stopPreview();
  }, [previewable, stopPreview]);
  const failure = previewing?.failure ? t(PREVIEW_FAILURES[previewing.failure]) : null;
  const note = failure ?? content.note;
  const select = (id: string) => {
    stopPreview();
    content.onSelect(id);
    onDone();
  };
  const previewButton = (choice: VoiceChoice) => {
    const selection = preview?.selectionFor(choice.id);
    if (!selection) return null;
    const phase = previewing?.id === choice.id ? previewing.phase : null;
    const running = phase === 'preparing' || phase === 'playing';
    return (
      <Pressable
        accessibilityLabel={t(
          running ? 'settings.voice.stopPreviewVoice' : 'settings.voice.previewVoice',
          { voice: choice.title },
        )}
        accessibilityRole="button"
        accessibilityState={{ busy: phase === 'preparing' }}
        onPress={() => running ? stopPreview() : void startPreview(choice.id, selection)}
        style={({ pressed }) => [styles.preview, pressed && mobileInteractionStyles.pressed]}
        testID={`settings.voice.sheet.preview.${choice.id}`}
      >
        {phase === 'preparing' ? (
          <ActivityIndicator color={colors.textSecondary} size="small" />
        ) : phase === 'playing' ? (
          <Square color={colors.textPrimary} fill={colors.textPrimary} size={iconSize.sm} />
        ) : (
          <Volume2 color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
        )}
      </Pressable>
    );
  };

  return (
    <SheetSurface
      bottomInset={insets.bottom}
      heights={heights}
      onBack={onBack}
      onClose={onClose}
      onSnapChange={setSnap}
      pinnedTop={searchable || note ? (
        <>
        {searchable ? <View style={styles.search}>
          <Search color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <TextInput
            accessibilityLabel={placeholder}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            onChangeText={setQuery}
            onFocus={() => setSnap('full')}
            placeholder={placeholder}
            placeholderTextColor={colors.textPlaceholder}
            returnKeyType="search"
            style={styles.searchInput}
            testID="settings.voice.sheet.search"
            value={query}
          />
        </View> : null}
        {note ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.note, styles.pinnedNote, failure ? styles.failure : null]}
            testID="settings.voice.sheet.note"
          >
            {note}
          </Text>
        ) : null}
        </>
      ) : null}
      renderScrollContent={(scrollProps) => (
        <FlatList
          {...scrollProps}
          ListEmptyComponent={content.loading ? (
            <ActivityIndicator color={colors.textSecondary} style={styles.empty} />
          ) : (
            <Text style={[styles.note, styles.empty]}>
              {t(query.trim() ? 'settings.voice.noVoiceMatch' : 'settings.voice.voiceListEmpty')}
            </Text>
          )}
          ListFooterComponent={items.length === 0 ? undefined : content.loading ? (
            <ActivityIndicator color={colors.textSecondary} style={styles.empty} />
          ) : content.footer ? (
            <Text style={[styles.note, styles.footer]}>{content.footer}</Text>
          ) : undefined}
          data={items}
          initialNumToRender={16}
          keyExtractor={(item) => item.key}
          keyboardDismissMode="on-drag"
          renderItem={({ item }) => {
            if (item.type === 'title') {
              return <Text accessibilityRole="header" style={styles.sectionTitle}>{item.title}</Text>;
            }
            if (item.type === 'custom') {
              return (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => select(item.id)}
                  style={({ pressed }) => [styles.option, pressed && mobileInteractionStyles.pressed]}
                  testID="settings.voice.sheet.customId"
                >
                  <Text style={styles.optionTitle}>
                    {t('settings.voice.useVoiceId', { id: item.id })}
                  </Text>
                </Pressable>
              );
            }
            const { choice } = item;
            const selected = choice.id === selectedId;
            return (
              <View style={[styles.choice, selected && styles.choiceSelected]}>
                <Pressable
                  accessibilityLabel={[choice.title, choice.detail].filter(Boolean).join(', ')}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  onPress={() => select(choice.id)}
                  style={({ pressed }) => [
                    styles.option,
                    styles.optionPress,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID={`settings.voice.sheet.option.${choice.id}`}
                >
                  <View style={styles.optionText}>
                    <Text style={styles.optionTitle}>{choice.title}</Text>
                    {choice.detail ? <Text style={styles.note}>{choice.detail}</Text> : null}
                  </View>
                  {selected ? (
                    <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} />
                  ) : null}
                </Pressable>
                {previewButton(choice)}
              </View>
            );
          }}
        />
      )}
      snap={snap}
      testID="settings.voice.sheet"
      title={content.title}
    >
      {null}
    </SheetSurface>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  search: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.sm,
    marginTop: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
  },
  searchInput: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.regular,
    minWidth: 0,
    paddingVertical: spacing.sm,
  },
  sectionTitle: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
    paddingBottom: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  choice: { alignItems: 'center', borderRadius: radius.container, flexDirection: 'row' },
  choiceSelected: { backgroundColor: colors.surfaceChip },
  option: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  optionPress: { flex: 1, minWidth: 0 },
  preview: { alignItems: 'center', height: 48, justifyContent: 'center', width: 48 },
  optionText: { flex: 1, gap: spacing.xs / 2, minWidth: 0 },
  optionTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  note: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  pinnedNote: { paddingBottom: spacing.sm, paddingHorizontal: spacing.md },
  failure: { color: colors.errorText },
  empty: { paddingVertical: spacing.xl, textAlign: 'center' },
  footer: { paddingHorizontal: spacing.md, paddingVertical: spacing.md },
});
