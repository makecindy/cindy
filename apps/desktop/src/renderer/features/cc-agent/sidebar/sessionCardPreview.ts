export function resolveSessionCardBody(args: {
  variant: 'card' | 'list';
  pinned: boolean;
  summary?: string | null;
  preview?: string | null;
}): string | null {
  if (args.variant === 'card' && args.pinned) {
    const summary = args.summary?.trim();
    if (summary) return summary;
  }
  const preview = args.preview?.trim();
  return preview || null;
}
