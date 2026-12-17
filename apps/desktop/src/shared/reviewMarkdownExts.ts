export const REVIEW_MARKDOWN_EXTS: ReadonlySet<string> = new Set([
  '.md',
  '.mdx',
  '.markdown',
  '.mkd',
  '.mdown',
]);

export function reviewMarkdownExtensionOf(gitPath: string | null | undefined): string {
  const name = gitPath?.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

export function isReviewMarkdownPath(gitPath: string | null | undefined): boolean {
  return REVIEW_MARKDOWN_EXTS.has(reviewMarkdownExtensionOf(gitPath));
}
