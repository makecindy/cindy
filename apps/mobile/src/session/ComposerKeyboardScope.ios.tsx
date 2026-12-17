import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { Platform, type ViewProps } from 'react-native';

export const ComposerKeyboardScope = Platform.OS === 'ios' && Platform.isPad
  && requireOptionalNativeModule<{ hardwareSubmit?: boolean }>('CindyComposer')?.hardwareSubmit
  ? requireNativeView<ViewProps & { onHardwareSubmit(): void }>('CindyComposer', 'KeyboardScope')
  : null;
