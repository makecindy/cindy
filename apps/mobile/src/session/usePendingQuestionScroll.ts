import type { TextInputInstance, ScrollViewInstance } from 'react-native';
import { createContext, useCallback, useRef } from 'react';
import type { FocusEvent, LayoutChangeEvent } from 'react-native';

type InputTarget = FocusEvent['target'] & Partial<Pick<TextInputInstance, 'isFocused'>>;

export const PendingAnswerTrailingInsetContext = createContext<((inset: number) => void) | null>(null);

export function usePendingQuestionScroll(requestId: string | null) {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const focused = useRef<{ requestId: string | null; input: InputTarget } | null>(null);
  const metrics = useRef({ content: 0, viewport: 0, trailingInset: 0 });
  const reveal = useCallback(() => {
    const current = focused.current;
    if (!requestId || current?.requestId !== requestId || !current.input.isFocused?.()) return;
    const { content, viewport, trailingInset } = metrics.current;
    if (trailingInset > 0 && content > 0 && viewport > 0) {
      scrollRef.current?.scrollTo({ y: Math.max(0, content - viewport - trailingInset), animated: false });
      return;
    }
    scrollRef.current?.scrollToEnd({ animated: false });
  }, [requestId]);
  const onFocus = (event: FocusEvent) => {
    focused.current = { requestId, input: event.target as InputTarget };
    reveal();
  };
  const onBlur = (event: FocusEvent) => {
    if (focused.current?.input === event.target) focused.current = null;
  };
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    metrics.current.viewport = event.nativeEvent.layout.height;
    reveal();
  }, [reveal]);
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    metrics.current.content = height;
    reveal();
  }, [reveal]);
  const setTrailingInset = useCallback((inset: number) => {
    if (metrics.current.trailingInset === inset) return;
    metrics.current.trailingInset = inset;
    reveal();
  }, [reveal]);
  return { scrollRef, onFocus, onBlur, onLayout, onContentSizeChange, setTrailingInset, reveal };
}
