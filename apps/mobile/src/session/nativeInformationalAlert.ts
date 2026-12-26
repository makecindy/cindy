import { Alert, Platform } from 'react-native';
import { presentNativeActionMenu } from './nativeModalPresentation';

export function presentNativeInformationalAlert(title: string, message?: string): void {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
    Alert.alert(title, message);
    return;
  }
  presentNativeActionMenu(dismiss => Alert.alert(title, message, [{ onPress: dismiss }], { onDismiss: dismiss }));
}
