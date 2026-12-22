const IDE_OPENED_FILE_OPEN_TAG = '<ide_opened_file>';
const IDE_OPENED_FILE_CLOSE_TAG = '</ide_opened_file>';

export function stripCompleteIdeOpenedFileBlocks(text: string): string {
  let cursor = 0;
  let output = '';

  while (cursor < text.length) {
    const openIndex = text.indexOf(IDE_OPENED_FILE_OPEN_TAG, cursor);
    if (openIndex < 0) return output + text.slice(cursor);

    const contentStart = openIndex + IDE_OPENED_FILE_OPEN_TAG.length;
    const closeIndex = text.indexOf(IDE_OPENED_FILE_CLOSE_TAG, contentStart);
    if (closeIndex < 0) return output + text.slice(cursor);

    const nestedOpenIndex = text.indexOf(IDE_OPENED_FILE_OPEN_TAG, contentStart);
    if (nestedOpenIndex >= 0 && nestedOpenIndex < closeIndex) {
      output += text.slice(cursor, nestedOpenIndex);
      cursor = nestedOpenIndex;
      continue;
    }

    output += text.slice(cursor, openIndex);
    output += '\n';
    cursor = closeIndex + IDE_OPENED_FILE_CLOSE_TAG.length;
  }

  return output;
}
