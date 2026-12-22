import { type NavigationAction, usePreventRemove } from 'expo-router/react-navigation';
import { useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'react-native';

export function useConfirmLeaveWhileUploading(active: boolean): () => Promise<boolean> {
  const { t } = useTranslation();
  const navigation = useNavigation();
  const discardedRef = useRef(false);
  const pendingRef = useRef<Promise<boolean> | null>(null);
  const [leaveAction, setLeaveAction] = useState<NavigationAction | null>(null);
  usePreventRemove(active && !leaveAction, ({ data }) => {
    if (pendingRef.current || discardedRef.current) return;
    let settle!: (discard: boolean) => void;
    pendingRef.current = new Promise<boolean>((resolve) => { settle = resolve; });
    let decided = false;
    const decide = (discard: boolean) => {
      if (decided) return;
      decided = true;
      pendingRef.current = null;
      settle(discard);
    };
    Alert.alert(
      t('session.leaveWhileUploading.title'),
      t('session.leaveWhileUploading.body'),
      [
        { text: t('session.leaveWhileUploading.stay'), style: 'cancel', onPress: () => decide(false) },
        {
          text: t('session.leaveWhileUploading.discard'),
          style: 'destructive',
          onPress: () => {
            discardedRef.current = true;
            decide(true);
            setLeaveAction(data.action);
          },
        },
      ],
      { cancelable: true, onDismiss: () => decide(false) },
    );
  });
  useEffect(() => {
    if (leaveAction) navigation.dispatch(leaveAction);
  }, [leaveAction, navigation]);
  return useCallback(async () => (await pendingRef.current) ?? discardedRef.current, []);
}
