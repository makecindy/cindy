import { memo, useEffect, useMemo, useState } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { MarkdownSelectableText } from './MarkdownSelectableText';
import { tokenizeCode, type CodeTokenKind } from './codeHighlight';
import { claimImmediateHighlight, queueHighlight } from './codeHighlightSchedule';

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
  useEffect(() => (
    highlighted ? undefined : queueHighlight(tokens.length, () => setHighlighted(true))
  ), [highlighted, tokens.length]);
  return (
    <MarkdownSelectableText
      allowIosUITextView={allowIosUITextView}
      selectable={selectable}
      style={styles.markdownCodeText}
    >
      {!highlighted ? text : tokens.map((token, index) =>
        token.kind === 'plain' ? token.text : (
          <SpanComponent key={index} style={syntaxStyleFor(styles, token.kind)}>
            {token.text}
          </SpanComponent>
        ),
      )}
    </MarkdownSelectableText>
  );
});
