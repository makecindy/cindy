import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(
  path.resolve(__dirname, '../components/chat/UserMessage.tsx'),
  'utf8',
);

describe('UserMessage share-image privacy boundary', () => {
  it('marks the shared-task author line for stripping from share images', () => {
    expect(source).toMatch(
      /\{sharedAuthorName && \(\s*<span\s+\{\.\.\.\{ \[SHARE_SOURCE_ATTR\]: '' \}\}/,
    );
  });

  it('marks a bubble containing only a plugin annotation for stripping', () => {
    expect(source).toMatch(
      /\{\.\.\.\(inlineQuoteCount === 0 && !displayBubbleBody\.trim\(\) && !attachmentsInBubble\s*\? \{ \[SHARE_SOURCE_ATTR\]: '' \}\s*: \{\}\)\}/,
    );
  });
});
