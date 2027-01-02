import type { TFunction } from 'i18next';
import { Alert } from 'react-native';
import { copyMessageText } from './messageActions';

export function confirmCancelUpload(t: TFunction, text: string, current: () => boolean, cancel: () => void) {
  const cancelIfCurrent = () => {
    if (current()) cancel();
  };
  Alert.alert(t('message.queue.cancelSend'), t('message.queue.keepCaption'), [
    { text: t('shared.back'), style: 'cancel' },
    { text: t('message.queue.cancelSend'), style: 'destructive', onPress: cancelIfCurrent },
    {
      text: t('message.queue.copyAndCancel'),
      onPress: async () => {
        if (!current()) return;
        const copied = await copyMessageText(text);
        if (!current()) return;
        if (copied === 'copied') cancel();
        else Alert.alert(t('message.renderer.copyStateFailed'));
      },
    },
  ]);
}
