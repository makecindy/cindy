import { CameraView, useCameraPermissions } from 'expo-camera';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AppState, Linking, StyleSheet, View } from 'react-native';

import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export default function QrCameraScanner({
  paused,
  onScanned,
}: {
  paused: boolean;
  onScanned: (data: string) => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [autoRequest, setAutoRequest] = useState<'idle' | 'pending' | 'done'>('idle');

  useEffect(() => {
    if (!permission || permission.granted || !permission.canAskAgain || autoRequest !== 'idle') return;
    setAutoRequest('pending');
    void requestPermission()
      .catch(() => undefined)
      .finally(() => setAutoRequest('done'));
  }, [autoRequest, permission, requestPermission]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void getPermission().catch(() => undefined);
    });
    return () => subscription.remove();
  }, [getPermission]);

  let body;
  if (!permission || (!permission.granted && permission.canAskAgain && autoRequest !== 'done')) {
    body = null;
  } else if (!permission.granted) {
    body = (
      <View style={styles.permission} testID="qrScan.permission">
        <Text style={styles.permissionText}>{t('settings.qrLogin.cameraNeeded')}</Text>
        <MainWindowActionButton
          action={permission.canAskAgain
            ? {
                label: t('settings.qrLogin.grantCamera'),
                onPress: () => void requestPermission(),
                testID: 'qrScan.grantCamera',
                tone: 'primary',
              }
            : {
                label: t('settings.qrLogin.openSettings'),
                onPress: () => void Linking.openSettings().catch(() => undefined),
                testID: 'qrScan.openSettings',
                tone: 'primary',
              }}
        />
      </View>
    );
  } else {
    body = (
      <CameraView
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        facing="back"
        onBarcodeScanned={paused ? undefined : (result) => onScanned(result.data)}
        style={StyleSheet.absoluteFill}
        testID="qrScan.camera"
      />
    );
  }
  return <View style={styles.viewfinder}>{body}</View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  viewfinder: {
    alignSelf: 'stretch',
    aspectRatio: 1,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  permission: {
    alignItems: 'center',
    flex: 1,
    gap: spacing.md,
    justifyContent: 'center',
    padding: spacing.lg,
  },
  permissionText: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
    textAlign: 'center',
  },
});
