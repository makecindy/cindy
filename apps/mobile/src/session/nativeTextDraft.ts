import { useEffect, useRef } from 'react';
import { useNativeState } from '@expo/ui/swift-ui';

export type NativeTextState = ReturnType<typeof useNativeState<string>>;

export function useNativeTextDraft(value: string, emit: (text: string) => void): {
  text: NativeTextState;
  onTextChange: (text: string) => void;
} {
  const text = useNativeState(value);
  const typed = useRef(value);
  useEffect(() => {
    if (value === typed.current) return;
    typed.current = value;
    text.set(value);
  }, [value, text]);
  return {
    text,
    onTextChange: (next: string) => {
      typed.current = next;
      emit(next);
    },
  };
}
