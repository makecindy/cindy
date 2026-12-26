import { View } from 'react-native';
import { PendingSendMessage } from './MessageRenderer';
import type { MobilePendingSendItem } from './pendingSendItems';

export function VoiceSendPreview({ item, screenWidth }: {
  item: MobilePendingSendItem | null;
  screenWidth: number;
}) {
  return item ? (
    <View pointerEvents="none" testID="voice.pendingSend">
      <PendingSendMessage item={item} screenWidth={screenWidth} />
    </View>
  ) : null;
}
