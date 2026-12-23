import type { ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { DroppedImageBatchEvent } from './droppedImageAttachment';

export interface ComposerImageDropZoneProps {
  children?: ReactNode;
  enabled: boolean;
  maxCount?: number;
  onDropActiveChange?: (active: boolean) => void;
  onDropStart?: (count: number) => void;
  onDropCancelled?: () => void;
  onDropImages: (batch: DroppedImageBatchEvent) => void;
  overlayTestID?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export const nativeImageDropZoneAvailable = false;

export function ComposerImageDropZone({
  children,
  style,
  testID,
}: ComposerImageDropZoneProps) {
  return (
    <View style={style} testID={testID}>
      {children}
    </View>
  );
}
