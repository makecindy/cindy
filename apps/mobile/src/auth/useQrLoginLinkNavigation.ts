import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useRouter, useSegments } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  startQrAddAccountSession,
  takeQrLoginIntentForNavigation,
  usePendingQrLoginIntent,
} from '@/auth/qrLoginIntent';
import { BUILD_AUTH_REGION } from '@/config/env';

const DEVICE_NAME_MAX_LENGTH = 32;

function linkDeviceName(raw: string | undefined): string {
  const characters = Array.from((raw ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim());
  return characters.length > DEVICE_NAME_MAX_LENGTH
    ? `${characters.slice(0, DEVICE_NAME_MAX_LENGTH).join('')}…`
    : characters.join('');
}

export function useQrLoginLinkNavigation(): void {
  const pendingQrLogin = usePendingQrLoginIntent();
  const { t } = useTranslation();
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  const currentPageRef = useRef<string>(segments[0]);

  useEffect(() => { currentPageRef.current = segments[0]; }, [segments]);

  useEffect(() => {
    if (!auth.initialized || auth.recoveringSession || !pendingQrLogin) return;
    const intent = takeQrLoginIntentForNavigation(pendingQrLogin.id, auth.isAuthenticated);
    if (!intent) return;
    if (!intent.payload) {
      Alert.alert(t('settings.qrLogin.wrongCode'));
      return;
    }
    const { payload } = intent;
    const begin = () => {
      startQrAddAccountSession();
      void auth.beginQrLogin(payload);
      if (currentPageRef.current !== 'add-account') router.push('/add-account');
    };
    if (payload.region !== BUILD_AUTH_REGION) {
      begin();
      return;
    }
    const owner = getMobileAuthOwner();
    const name = linkDeviceName(payload.deviceName);
    const message = t('settings.qrLogin.switchMessage');
    Alert.alert(
      t('devices.list.accounts.runningTitle'),
      name ? `${message}\n\n${t('settings.qrLogin.switchDevice', { name })}` : message,
      [
        { text: t('devices.common.cancel'), style: 'cancel' },
        {
          text: t('devices.list.accounts.switchConfirm'),
          onPress: () => { if (isMobileAuthOwnerCurrent(owner)) begin(); },
        },
      ],
    );
  }, [auth, pendingQrLogin, router, t]);
}
