import { useLayoutEffect, useMemo } from 'react';

type ActivatableOption = {
  disabled?: boolean;
  closesOnSelect?: boolean;
  onPress(): void;
};

export function useHomeSectionOptionsPresentation(
  visible: boolean,
  onClose: () => void,
  closesOnSelect = false,
  presentationKey?: object | symbol | null,
) {
  const presentation = useMemo(() => ({ acceptingActions: visible, key: presentationKey }), [visible, presentationKey]);
  useLayoutEffect(() => {
    presentation.acceptingActions = visible;
    return () => { presentation.acceptingActions = false; };
  }, [presentation, visible]);

  const requestClose = () => {
    if (!presentation.acceptingActions) return;
    presentation.acceptingActions = false;
    onClose();
  };
  const activate = (item: ActivatableOption) => {
    if (item.disabled || !presentation.acceptingActions) return;
    if (item.closesOnSelect ?? closesOnSelect) presentation.acceptingActions = false;
    item.onPress();
  };
  return { activate, requestClose };
}
