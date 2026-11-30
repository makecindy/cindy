import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { validateCustomUrlSchemeInput } from '@cindy/maker-shared/custom-url-scheme';
import { Text, TextInput } from '@/components/AppText';
import { SimpleStackHeader, simpleScrollInsetProps, simpleScrollScreenSafeAreaEdges } from '@/platform/chrome';
import {
  addMobileAllowedCustomUrlScheme,
  removeMobileAllowedCustomUrlScheme,
  useMobileCustomUrlSchemes,
} from '@/settings/customUrlSchemesPreference';
import { SettingsGroup } from '@/session/SettingsGroupRows';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

export default function CustomUrlSchemesScreen() {
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { schemes } = useMobileCustomUrlSchemes();
  const [draft, setDraft] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleAdd = async () => {
    const trimmed = draft.trim();
    if (!trimmed || saving) return;
    const validation = validateCustomUrlSchemeInput(trimmed);
    if (!validation.ok) {
      setErrorText(
        validation.reason === 'blocked'
          ? t('settings.customUrlSchemes.blockedError')
          : t('settings.customUrlSchemes.invalidError'),
      );
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      const res = await addMobileAllowedCustomUrlScheme(trimmed);
      if (res.ok) {
        setDraft('');
      } else {
        setErrorText(
          res.reason === 'blocked'
            ? t('settings.customUrlSchemes.blockedError')
            : t('settings.customUrlSchemes.invalidError'),
        );
      }
    } catch {
      setErrorText(t('settings.customUrlSchemes.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async (scheme: string) => {
    if (saving) return;
    setSaving(true);
    setErrorText(null);
    try {
      await removeMobileAllowedCustomUrlScheme(scheme);
    } catch {
      setErrorText(t('settings.customUrlSchemes.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView style={styles.screen} edges={simpleScrollScreenSafeAreaEdges()}>
      <SimpleStackHeader
        title={t('settings.customUrlSchemes.title')}
        onBack={() => goBackGuarded(router, '/settings')}
      />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        {...simpleScrollInsetProps}
      >
        <SettingsGroup
          title={t('settings.customUrlSchemes.addTitle')}
          footer={t('settings.customUrlSchemes.description')}
          messages={[errorText ? { text: errorText } : null]}
        >
          <View style={styles.inputRow}>
            <TextInput
              value={draft}
              onChangeText={(value) => {
                setDraft(value);
                if (errorText) setErrorText(null);
              }}
              placeholder={t('settings.customUrlSchemes.placeholder')}
              placeholderTextColor={colors.textPlaceholder}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={() => { void handleAdd(); }}
              editable={!saving}
              style={styles.input}
              testID="settings.customUrlSchemes.input"
            />
            <Pressable
              accessibilityRole="button"
              disabled={saving || !draft.trim()}
              onPress={() => { void handleAdd(); }}
              style={({ pressed }) => [
                styles.addButton,
                (saving || !draft.trim()) && styles.addButtonDisabled,
                pressed && styles.addButtonPressed,
              ]}
              testID="settings.customUrlSchemes.addButton"
            >
              <Text style={styles.addButtonText}>{t('settings.customUrlSchemes.add')}</Text>
            </Pressable>
          </View>
        </SettingsGroup>

        <SettingsGroup title={t('settings.customUrlSchemes.listTitle')}>
          {schemes.length === 0 ? (
            <View style={styles.emptyRow}>
              <Text style={styles.emptyText}>{t('settings.customUrlSchemes.empty')}</Text>
            </View>
          ) : (
            schemes.map((scheme, index) => (
              <View
                key={scheme}
                style={[styles.schemeRow, index > 0 && styles.schemeRowDivider]}
                testID={`settings.customUrlSchemes.item.${scheme}`}
              >
                <Text style={styles.schemeName}>{`${scheme}://`}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('settings.customUrlSchemes.removeAriaLabel', { scheme: `${scheme}://` })}
                  disabled={saving}
                  onPress={() => { void handleRemove(scheme); }}
                  style={styles.removeButton}
                  testID={`settings.customUrlSchemes.remove.${scheme}`}
                >
                  <Text style={styles.removeButtonText}>{t('settings.customUrlSchemes.remove')}</Text>
                </Pressable>
              </View>
            ))
          )}
        </SettingsGroup>
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.surface,
    },
    scroll: {
      flex: 1,
    },
    content: {
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.xxl,
      gap: spacing.lg,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      minHeight: 48,
    },
    input: {
      flex: 1,
      fontSize: typeScale.body,
      color: colors.textPrimary,
      paddingVertical: spacing.xs,
    },
    addButton: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
      minHeight: 36,
      justifyContent: 'center',
    },
    addButtonDisabled: {
      opacity: 0.45,
    },
    addButtonPressed: {
      opacity: 0.85,
    },
    addButtonText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    emptyRow: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
    },
    emptyText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      color: colors.textSecondary,
    },
    schemeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      minHeight: 48,
    },
    schemeRowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    schemeName: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    removeButton: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      minHeight: 36,
      justifyContent: 'center',
    },
    removeButtonText: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      color: colors.errorText,
      fontWeight: fontWeight.medium,
    },
  });
