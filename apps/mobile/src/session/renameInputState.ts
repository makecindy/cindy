import { Dimensions, Platform } from 'react-native';

export function renameInputState({ draft, visible, editable }: {
  draft: string;
  visible: boolean;
  editable: boolean;
}) {
  const canSave = editable && draft.trim().length > 0;
  const screen = visible && editable && !canSave && Platform.OS === 'android' ? Dimensions.get('screen') : null;
  return {
    canSave,
    editable,
    submitBehavior: screen && Math.min(screen.width, screen.height) >= 600 ? 'submit' : undefined,
  } as const;
}
