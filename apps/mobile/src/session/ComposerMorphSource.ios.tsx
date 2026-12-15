import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { useCallback, useRef, type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { ComposerMorphOrigin } from './composerGeometry';
import { rememberComposerGeometry } from './composerMorph';

type NativeProps = {
  actionDisabled: boolean; style?: StyleProp<ViewStyle>; children?: ReactNode;
  onAction(event: { nativeEvent: { origin?: ComposerMorphOrigin } }): void;
  onGeometry(event: { nativeEvent: ComposerMorphOrigin }): void;
};
const NativeSource = requireOptionalNativeModule('CindyComposerMorph')
  ? requireNativeView<NativeProps>('CindyComposerMorph', 'CindyComposerMorphSource') : null;

export function ComposerMorphSource({ disabled, reportGeometry = true, onAction, style, children }: {
  disabled: boolean; reportGeometry?: boolean; onAction(origin?: ComposerMorphOrigin): void; style?: StyleProp<ViewStyle>; children: ReactNode;
}) {
  const action = useRef(onAction); action.current = onAction;
  const reportGeometryRef = useRef(reportGeometry); reportGeometryRef.current = reportGeometry;
  const handleAction = useCallback((event: { nativeEvent: { origin?: ComposerMorphOrigin } }) => action.current(event.nativeEvent.origin), []);
  const handleGeometry = useCallback((event: { nativeEvent: ComposerMorphOrigin }) => {
    if (!reportGeometryRef.current) return;
    rememberComposerGeometry(event.nativeEvent);
  }, []);
  if (!NativeSource) return <View style={style}>{children}</View>;
  return <NativeSource actionDisabled={disabled} onAction={handleAction} onGeometry={handleGeometry} style={style}>{children}</NativeSource>;
}
