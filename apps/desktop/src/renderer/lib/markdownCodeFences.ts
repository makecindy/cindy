import { lexMarkdownStructure } from '@cindy/maker-shared/markdown-share-lex';

export function closeUnclosedCodeFences(text: string): string {
  if (!/`{3}|~{3}/.test(text)) return text;
  const { openFence } = lexMarkdownStructure(text.replace(/\r\n?/g, '\n'));
  if (!openFence) return text;
  const separator = text.endsWith('\n') ? '' : '\n';
  return `${text}${separator}${openFence.closingLine}`;
}
