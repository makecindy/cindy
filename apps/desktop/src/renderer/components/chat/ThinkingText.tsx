import { Fragment, memo, useMemo } from 'react';
import { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';

export { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
export type { ThinkingTextToken } from '@cindy/maker-shared/thinking-text';

export const ThinkingText = memo(function ThinkingText({ content }: { content: string }) {
  const tokens = useMemo(() => tokenizeThinkingText(content), [content]);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === 'strong') {
          return (
            <span key={`strong-${index}`} data-thinking-markup="strong" className="font-medium">
              {token.value}
            </span>
          );
        }
        if (token.kind === 'code') {
          return (
            <code
              key={`code-${index}`}
              data-thinking-markup="code"
              className="font-mono not-italic"
            >
              {token.value}
            </code>
          );
        }
        return <Fragment key={`text-${index}`}>{token.value}</Fragment>;
      })}
    </>
  );
});

export const ThinkingSheenText = memo(function ThinkingSheenText({ content }: { content: string }) {
  const tokens = useMemo(() => tokenizeThinkingText(content), [content]);
  return (
    <>
      {tokens.map((token, index) =>
        token.kind === 'code'
          ? <code key={index} className="font-mono not-italic" data-sheen-text={token.value} />
          : <span key={index} className={token.kind === 'strong' ? 'font-medium' : undefined} data-sheen-text={token.value} />,
      )}
    </>
  );
});
