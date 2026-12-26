import { View } from 'react-native';
import { Image, RNHostView, Text } from '@expo/ui/swift-ui';
import { font, foregroundStyle, frame, listRowInsets } from '@expo/ui/swift-ui/modifiers';
import { iconSize, useTheme } from '@/theme';
import { spacing } from '@/theme/tokens';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeSection } from './ComposerNativeSection';
import { ComposerNativeRow } from './ComposerNativeRow';
import { ComposerSectionSettingsHeader } from './composerSectionHeader';
import type { HomeSectionOptionsSheetProps } from './HomeSectionOptionsSheet';
import { useHomeSectionOptionsPresentation } from './useHomeSectionOptionsPresentation';

const ROW_INSETS = [listRowInsets({ top: 0, bottom: 0, leading: spacing.lg, trailing: spacing.lg })];
const MULTILINE_ROW_INSETS = [listRowInsets({ top: spacing.sm, bottom: spacing.sm, leading: spacing.lg, trailing: spacing.lg })];
const LEADING_ICON_WIDTH = 24;

export function HomeSectionOptionsSheet({
  visible,
  title,
  header,
  sections,
  testID,
  closesOnSelect,
  presentationKey,
  onClose,
  onClosed,
}: HomeSectionOptionsSheetProps) {
  const { colors } = useTheme();
  const visibleSections = sections.filter((section) => section.items.length > 0);
  const { activate, requestClose } = useHomeSectionOptionsPresentation(visible, onClose, closesOnSelect, presentationKey);

  return (
    <ComposerSheet
      nativeContent
      visible={visible}
      onClose={requestClose}
      onClosed={onClosed}
      title={title}
      testID={testID}
    >
      <ComposerSectionSettingsHeader.Provider value={true}>
        {header ? (
          <ComposerNativeSection>
            <RNHostView matchContents={{ vertical: true }}>
              <View>{header}</View>
            </RNHostView>
          </ComposerNativeSection>
        ) : null}
        {visibleSections.map((section) => (
          <ComposerNativeSection
            key={section.id}
            title={section.title}
            footer={section.footer ? (
              <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
                {section.footer}
              </Text>
            ) : undefined}
          >
            {section.items.map((item) => (
              <ComposerNativeRow
                key={item.id}
                modifiers={item.subtitle ? MULTILINE_ROW_INSETS : ROW_INSETS}
                leading={item.sfSymbol ? (
                  <Image
                    systemName={item.sfSymbol as never}
                    size={iconSize.action}
                    modifiers={[foregroundStyle(colors.textSecondary), frame({ width: LEADING_ICON_WIDTH })]}
                  />
                ) : undefined}
                title={item.title}
                subtitle={item.subtitle}
                selected={item.selected}
                disabled={item.disabled}
                onPress={() => activate(item)}
                testID={item.testID}
              />
            ))}
          </ComposerNativeSection>
        ))}
      </ComposerSectionSettingsHeader.Provider>
    </ComposerSheet>
  );
}
