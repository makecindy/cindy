import { Modal, type ModalProps } from 'react-native';
import { useNativeSheetPresentation } from './nativeModalPresentation';

export function NativePreviewModal({ visible = true, ...props }: ModalProps) {
  useNativeSheetPresentation({ kind: 'sheet-modal', name: 'native-preview', visible });
  return <Modal {...props} visible={visible} />;
}
