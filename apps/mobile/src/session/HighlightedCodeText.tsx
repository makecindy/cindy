import { memo, useEffect, useMemo, useState } from 'react';
import { Platform, type StyleProp, type TextStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { MarkdownSelectableText } from './MarkdownSelectableText';
import { tokenizeCode, type CodeTokenKind } from './codeHighlight';
import { claimImmediateHighlight, queueHighlight } from './codeHighlightSchedule';
import { SelectionHoldGuard, useSelectionHold } from './codeSelectionHold';

type HighlightedCodeStyles = Record<
  'markdownCodeText' | 'syntaxKeyword' | 'syntaxString' | 'syntaxComment' | 'syntaxNumber' | 'syntaxFunction' | 'syntaxProperty',
  StyleProp<TextStyle>
>;

function syntaxStyleFor(
  styles: HighlightedCodeStyles,
  kind: Exclude<CodeTokenKind, 'plain'>,
): StyleProp<TextStyle> {
  switch (kind) {
    case 'keyword': return styles.syntaxKeyword;
    case 'string': return styles.syntaxString;
    case 'comment': return styles.syntaxComment;
    case 'number': return styles.syntaxNumber;
    case 'function': return styles.syntaxFunction;
    case 'property': return styles.syntaxProperty;
  }
}

export const HighlightedCodeText = memo(function HighlightedCodeText({
  SpanComponent,
  allowIosUITextView,
  language,
  selectable,
  styles,
  text,
}: {
  SpanComponent: typeof Text;
  allowIosUITextView: boolean;
  language: string | undefined;
  selectable: boolean;
  styles: HighlightedCodeStyles;
  text: string;
}) {
  const tokens = useMemo(() => tokenizeCode(text, language), [language, text]);
  const [highlighted, setHighlighted] = useState(() => (
    tokens.every((token) => token.kind === 'plain') || claimImmediateHighlight(tokens.length)
  ));
  const { handlers, held, release } = useSelectionHold();
  const coloured = highlighted && !held;
  useEffect(() => (
    highlighted || held ? undefined : queueHighlight(tokens.length, () => setHighlighted(true))
  ), [held, highlighted, tokens.length]);
  const watchSelection = Platform.OS === 'android' && selectable && !coloured;
  return (<>
    <MarkdownSelectableText
      {...(watchSelection ? handlers : undefined)}
      allowIosUITextView={allowIosUITextView}
      selectable={selectable}
      style={styles.markdownCodeText}
    >
      {!coloured ? text : tokens.map((token, index) =>
        token.kind === 'plain' ? token.text : (
          <SpanComponent key={index} style={syntaxStyleFor(styles, token.kind)}>
            {token.text}
          </SpanComponent>
        ),
      )}
    </MarkdownSelectableText>
    {held ? <SelectionHoldGuard onLost={release} selectable={selectable} /> : null}
  </>);
});
