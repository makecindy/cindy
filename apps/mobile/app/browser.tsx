import { useState } from 'react';
import { useRouter } from 'expo-router';
import { Globe, X } from 'lucide-react-native';
import { Alert, Keyboard, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { HtmlWebsiteBrowser, type WebsiteVisit } from '@/session/HtmlWebsiteBrowser';
import { normalizeBrowserAddress } from '@/session/browserAddress';
import { iconSize, spacing, useTheme } from '@/theme';

const emptyPreviewClosed = Promise.resolve();
const browserBarHeight = 52;

export default function BrowserScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const safe = useSafeAreaInsets();
  const [address, setAddress] = useState('');
  const [visit, setVisit] = useState<WebsiteVisit | null>(null);
  const title = t('devices.list.menu.browser');
  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };
  const open = () => {
    const url = normalizeBrowserAddress(address);
    if (!url) {
      Alert.alert(t('files.preview.browserInvalidAddress'));
      return;
    }
    Keyboard.dismiss();
    setVisit({ url, snapshotClosed: emptyPreviewClosed });
  };
  const left = safe.left + spacing.sm;
  const right = safe.right + spacing.sm;
  if (visit) {
    return (
      <HtmlWebsiteBrowser
        visit={visit}
        returnToFile={false}
        insets={{ top: safe.top + browserBarHeight, left: safe.left, right: safe.right, bottom: safe.bottom + browserBarHeight }}
        chrome={{ top: safe.top, left, right, bottom: safe.bottom, onClose: close }}
        onReturn={close}
      />
    );
  }
  return (
    <View style={[styles.fill, { backgroundColor: colors.surface, paddingTop: safe.top, paddingBottom: safe.bottom, paddingLeft: left, paddingRight: right }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={t('files.preview.done')} onPress={close} testID="mobileBrowser.close" style={styles.button}>
        <X color={colors.textPrimary} size={iconSize.xl} />
      </Pressable>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
        <Text accessibilityRole="header" style={{ color: colors.textPrimary }}>{title}</Text>
        <View style={styles.form}>
          <TextInput
            accessibilityLabel={t('files.preview.browserAddress')}
            testID="mobileBrowser.address"
            placeholder="https://example.org"
            placeholderTextColor={colors.textPlaceholder}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            value={address}
            onChangeText={setAddress}
            onSubmitEditing={open}
            style={[styles.input, { borderColor: colors.textSecondary, color: colors.textPrimary }]}
          />
          <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={!address.trim()} accessibilityState={{ disabled: !address.trim() }} onPress={open} testID="mobileBrowser.open" style={styles.button}>
            <Globe color={address.trim() ? colors.textPrimary : colors.textTertiary} size={iconSize.xl} />
          </Pressable>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  button: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  body: { gap: spacing.md, padding: spacing.md, alignSelf: 'center', width: '100%', maxWidth: 680 },
  form: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  input: { flex: 1, minHeight: 44, paddingHorizontal: spacing.md, borderWidth: StyleSheet.hairlineWidth },
});
