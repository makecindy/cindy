import { createContext, useCallback, useContext, useEffect, useRef } from 'react';
import { BackHandler, Modal, type ModalProps } from 'react-native';
import { useNativeSheetPresentation } from './nativeModalPresentation';

type RegisterBack = (onBack: () => void) => () => void;
const PreviewBackContext = createContext<RegisterBack | null>(null);

export function usePreviewBack(onBack: () => void): void {
  const register = useContext(PreviewBackContext);
  useEffect(() => {
    if (register) return register(onBack);
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onBack();
      return true;
    });
    return () => subscription.remove();
  }, [onBack, register]);
}

export function NativePreviewModal({ visible = true, onRequestClose, ...props }: ModalProps) {
  useNativeSheetPresentation({ kind: 'sheet-modal', name: 'native-preview', visible });
  const backStack = useRef<(() => void)[]>([]);
  const register = useCallback<RegisterBack>((onBack) => {
    backStack.current = [...backStack.current, onBack];
    return () => {
      backStack.current = backStack.current.filter((entry) => entry !== onBack);
    };
  }, []);
  return (
    <PreviewBackContext.Provider value={register}>
      <Modal
        {...props}
        visible={visible}
        onRequestClose={(event) => {
          const onBack = backStack.current.at(-1);
          if (onBack) onBack();
          else onRequestClose?.(event);
        }}
      />
    </PreviewBackContext.Provider>
  );
}
