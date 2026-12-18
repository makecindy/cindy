import type { MarkdownToDocxOptions } from './markdownToDocx.js';

export type { MarkdownToDocxOptions };

export async function markdownToDocxBuffer(
  markdown: string,
  options: MarkdownToDocxOptions = {},
): Promise<Buffer> {
  const [{ Packer }, { buildMarkdownDocument }] = await Promise.all([
    import('docx'),
    import('./markdownToDocx.js'),
  ]);
  return Packer.toBuffer(buildMarkdownDocument(markdown, options));
}
