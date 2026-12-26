import { markdownPreviewText } from '../shared/markdownPreviewText';

export function notificationPlainText(markdown: string, imageFallback = 'Image'): string {
  return markdownPreviewText(markdown, { imageFallback });
}

export function notificationPreview(markdown: string, limit = 240, imageFallback = 'Image'): string {
  return truncateNotificationText(
    markdownPreviewText(markdown, { imageFallback, maxChars: limit }),
    limit,
  );
}

export function truncateNotificationText(text: string, limit: number): string {
  let preview = '';
  for (const character of text) {
    if (preview.length + character.length > limit) break;
    preview += character;
  }
  return preview;
}
