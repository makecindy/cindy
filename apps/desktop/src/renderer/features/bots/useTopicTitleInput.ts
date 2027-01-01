import { useEffect, useRef, useState, type RefObject } from 'react';
import { limitBotGroupTopicTitleEdit } from '@cindy/maker-shared/botGroupChat';

export function useTopicTitleInput(
  inputRef: RefObject<HTMLInputElement | null>,
  active: boolean,
  value: string,
  onChange: (value: string) => void,
) {
  const composing = useRef(false);
  const [candidate, setCandidate] = useState<string | null>(null);
  useEffect(() => {
    if (!active) {
      composing.current = false;
      setCandidate(null);
    }
  }, [active]);

  const commit = (raw: string) => {
    const input = inputRef.current;
    const caret = input?.selectionStart ?? raw.length;
    const next = limitBotGroupTopicTitleEdit(raw, value, raw.slice(caret));
    if (input && next !== raw) {
      const position = Math.max(0, caret - (raw.length - next.length));
      input.value = next;
      input.setSelectionRange(position, position);
    }
    onChange(next);
  };
  const finishComposition = () => {
    if (!composing.current) return;
    composing.current = false;
    setCandidate(null);
    if (inputRef.current) commit(inputRef.current.value);
  };
  return {
    value: candidate ?? value,
    onChange: (raw: string) => composing.current ? setCandidate(raw) : commit(raw),
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: finishComposition,
    onBlur: finishComposition,
  };
}
