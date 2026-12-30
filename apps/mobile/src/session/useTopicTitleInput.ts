import { useRef } from 'react';
import type { TextInputSelectionChangeEvent } from 'react-native';
import { limitBotGroupTopicTitleEdit } from '@cindy/maker-shared/botGroupChat';

export function useTopicTitleInput(value: string, onChange: (value: string) => void) {
  const selection = useRef<{ start: number; end: number } | null>(null);
  return {
    value,
    onSelectionChange: (event: TextInputSelectionChangeEvent) => {
      selection.current = event.nativeEvent.selection;
    },
    onBlur: () => { selection.current = null; },
    onChangeText: (raw: string) => {
      const range = selection.current;
      selection.current = null;
      const suffix = range && range.end <= value.length && raw.startsWith(value.slice(0, range.start))
        ? value.slice(range.end)
        : undefined;
      onChange(limitBotGroupTopicTitleEdit(raw, value, suffix));
    },
  };
}
