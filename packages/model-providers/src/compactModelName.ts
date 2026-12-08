const TRAILING_PAREN_TAG = / ?[（(][^()（）]+[)）]$/;
const LEADING_VENDOR_PREFIX = /^(?:Anthropic|OpenAI|Google|xAI|Moonshot|Zhipu|Alibaba)\s+(?=[A-Za-z\u4e00-\u9fff])/i;
const LEADING_CLAUDE_PREFIX = /^Claude\s+(?=[A-Za-z])/i;
const TRAILING_STATUS_WORD = /[ _-](?:Preview|Latest|Experimental|Beta|Alpha|Thinking)$/i;
const TRAILING_DATE_STAMP = /[ _-]20\d{6}$|[ _-]20\d{2}-\d{2}-\d{2}$/;

export function compactModelDisplayName(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null;
  let text = name.trim().replace(/\s+/g, ' ');
  if (!text) return null;

  while (TRAILING_PAREN_TAG.test(text)) {
    const stripped = text.replace(TRAILING_PAREN_TAG, '').trim();
    if (!stripped) break;
    text = stripped;
  }

  text = text.replace(LEADING_VENDOR_PREFIX, '').trim();
  text = text.replace(LEADING_CLAUDE_PREFIX, '').trim();

  for (;;) {
    const next = text
      .replace(TRAILING_DATE_STAMP, '')
      .replace(TRAILING_STATUS_WORD, '')
      .trim();
    if (!next || next === text) break;
    text = next;
  }

  return text || null;
}
