/**
 * 收起态智能路由触发器括号内展示用的极简模型短名（如 `Claude Opus 5.5` → `Opus 5.5`）。
 * 仅用于紧凑展示，绝不作为 wire ID、选路键或主列表全名使用。
 */

const TRAILING_PAREN_TAG = /\s*[（(][^()（）]+[)）]\s*$/;
const LEADING_VENDOR_PREFIX = /^(?:Anthropic|OpenAI|Google|xAI|Moonshot|Zhipu|Alibaba)\s+(?=[A-Za-z\u4e00-\u9fff])/i;
const LEADING_CLAUDE_PREFIX = /^Claude\s+(?=[A-Za-z])/i;
const TRAILING_STATUS_WORD = /(?:\s+|[-_])(?:Preview|Latest|Experimental|Beta|Alpha|Thinking)$/i;
const TRAILING_DATE_STAMP = /(?:\s+|[-_])20\d{6}$|(?:\s+|[-_])20\d{2}-\d{2}-\d{2}$/;

export function compactModelDisplayName(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null;
  let text = name.trim().replace(/\s+/g, ' ');
  if (!text) return null;

  // 逐层剥离尾部括号元信息（如 (Thinking)、(High)、(bridge)、(Preview)），但绝不把整串剥空。
  while (TRAILING_PAREN_TAG.test(text)) {
    const stripped = text.replace(TRAILING_PAREN_TAG, '').trim();
    if (!stripped) break;
    text = stripped;
  }

  // 去掉冗余厂商品牌前缀（仅当后面紧跟明确家族名时，避免剥成纯数字）。
  text = text.replace(LEADING_VENDOR_PREFIX, '').trim();
  // Claude 系列子家族（Opus / Sonnet / Haiku / Fable 等）自带高辨识度；纯数字版如 Claude 3.5 保留 Claude。
  text = text.replace(LEADING_CLAUDE_PREFIX, '').trim();

  // 去掉尾部日期戳与非版本状态词（Preview / Latest / Thinking 等），循环处理组合尾缀。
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
