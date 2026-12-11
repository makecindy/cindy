import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { decodeQrLoginUrl } from '@cindy/auth-client';

import { useAuth } from '@/auth/AuthContext';
import { isQrScanSupported } from '@/auth/qrScanSupport';
import { Text } from '@/components/AppText';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

const QrCameraScanner = lazy(() => import('@/auth/QrCameraScanner'));

const RESCAN_DELAY_MS = 1_500;

export default function QrScanScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const auth = useAuth();
  const [message, setMessage] = useState<string | null>(null);
  const handlingRef = useRef(false);
  const rescanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const supported = isQrScanSupported();

  const leave = useCallback(() => goBackGuarded(router, '/login'), [router]);

  useEffect(() => () => {
    if (rescanTimerRef.current) clearTimeout(rescanTimerRef.current);
  }, []);

  const handleScanned = useCallback((data: string) => {
    if (handlingRef.current) return;
    handlingRef.current = true;
    const payload = decodeQrLoginUrl(data);
    if (!payload) {
      setMessage(t('settings.qrLogin.wrongCode'));
      if (rescanTimerRef.current) clearTimeout(rescanTimerRef.current);
      rescanTimerRef.current = setTimeout(() => {
        handlingRef.current = false;
      }, RESCAN_DELAY_MS);
      return;
    }
    setMessage(null);
    void auth.dispatchLoginAction({ type: 'qr-claim', payload });
    leave();
  }, [auth, leave, t]);

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen} testID="qrScan.screen">
      <SimpleStackHeader scrollEdge title={t('settings.qrLogin.scanTitle')} backTestID="qrScan.back" onBack={leave} />
      <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content}>
        {supported ? (
          <Suspense fallback={<View style={styles.viewfinderFallback} />}>
            <QrCameraScanner paused={false} onScanned={handleScanned} />
          </Suspense>
        ) : null}
        <Text style={styles.hint}>{t('settings.qrLogin.hintLogin')}</Text>
        <Text style={styles.note}>{t('settings.qrLogin.hintLoginDetail')}</Text>
        {message ? (
          <Text accessibilityLiveRegion="polite" style={styles.error} testID="qrScan.message">{message}</Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  content: { gap: spacing.md, padding: spacing.lg, paddingTop: spacing.xl },
  viewfinderFallback: {
    alignSelf: 'stretch',
    aspectRatio: 1,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.container,
  },
  hint: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
  note: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  error: {
    color: colors.errorText,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
});
