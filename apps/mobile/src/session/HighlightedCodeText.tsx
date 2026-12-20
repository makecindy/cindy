import { memo, useLayoutEffect, useMemo, useState } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { MarkdownSelectableText } from './MarkdownSelectableText';
import { tokenizeCode, type CodeTokenKind } from './codeHighlight';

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

const CODE_HIGHLIGHT_DEFER_MS = 240;

export const HighlightedCodeText = memo(function HighlightedCodeText({
  SpanComponent,
  allowIosUITextView,
  defer = false,
  language,
  selectable,
  styles,
  text,
}: {
  SpanComponent: typeof Text;
  allowIosUITextView: boolean;
  defer?: boolean;
  language: string | undefined;
  selectable: boolean;
  styles: HighlightedCodeStyles;
  text: string;
}) {
  const [tokenizedText, setTokenizedText] = useState('');
  const settled = !defer || tokenizedText === text;
  useLayoutEffect(() => {
    if (!defer) return;
    const timer = setTimeout(() => setTokenizedText(text), CODE_HIGHLIGHT_DEFER_MS);
    return () => clearTimeout(timer);
  }, [defer, text]);
  const tokens = useMemo(() => (settled ? tokenizeCode(text, language) : []), [language, settled, text]);
  return (
    <MarkdownSelectableText
      allowIosUITextView={allowIosUITextView}
      selectable={selectable}
      style={styles.markdownCodeText}
    >
      {settled
        ? tokens.map((token, index) =>
          token.kind === 'plain' ? token.text : (
            <SpanComponent key={index} style={syntaxStyleFor(styles, token.kind)}>
              {token.text}
            </SpanComponent>
          ),
        )
        : text}
    </MarkdownSelectableText>
  );
});
