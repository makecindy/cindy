export type AttachmentRef = {
  messageId?: string;
} & (
  | { kind: 'image'; imageKey: string }
  | {
      kind: 'file';
      fileKey: string;
      fileName: string;
      fileSize?: number;
      video?: boolean;
    });

export interface UnsupportedEntry {
  type: string;
  label: string;
}

export interface ParsedIncoming {
  text: string;
  attachments: AttachmentRef[];
  unsupported: UnsupportedEntry[];
}

const EMPTY_RESULT: ParsedIncoming = {
  text: '',
  attachments: [],
  unsupported: [],
};

export const FEISHU_MERGE_FORWARD_PLACEHOLDER = '[合并转发消息]';

export function parseIncoming(
  msgType: string,
  rawContent: string,
): ParsedIncoming {
  if (msgType === 'merge_forward') {
    return { text: FEISHU_MERGE_FORWARD_PLACEHOLDER, attachments: [], unsupported: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return EMPTY_RESULT;
  }
  if (!parsed || typeof parsed !== 'object') return EMPTY_RESULT;
  const c = parsed as Record<string, unknown>;

  switch (msgType) {
    case 'text': {
      const text = typeof c.text === 'string' ? c.text.trim() : '';
      return { text, attachments: [], unsupported: [] };
    }
    case 'image': {
      const imageKey = typeof c.image_key === 'string' ? c.image_key : '';
      if (!imageKey) return EMPTY_RESULT;
      return {
        text: '',
        attachments: [{ kind: 'image', imageKey }],
        unsupported: [],
      };
    }
    case 'file': {
      const fileKey = typeof c.file_key === 'string' ? c.file_key : '';
      const fileName = typeof c.file_name === 'string' ? c.file_name : '';
      if (!fileKey) return EMPTY_RESULT;
      let fileSize: number | undefined;
      if (typeof c.file_size === 'number') fileSize = c.file_size;
      else if (typeof c.file_size === 'string') {
        const n = Number(c.file_size);
        if (Number.isFinite(n)) fileSize = n;
      }
      return {
        text: '',
        attachments: [
          { kind: 'file', fileKey, fileName: fileName || fileKey, fileSize },
        ],
        unsupported: [],
      };
    }
    case 'audio': {
      return {
        text: '',
        attachments: [],
        unsupported: [{ type: 'audio', label: '语音消息' }],
      };
    }
    case 'media': {
      const fileKey = typeof c.file_key === 'string' ? c.file_key : '';
      const fileName =
        typeof c.file_name === 'string' && c.file_name ? c.file_name : '视频.mp4';
      if (!fileKey) {
        return {
          text: '',
          attachments: [],
          unsupported: [{ type: 'media', label: `视频文件 ${fileName}` }],
        };
      }
      return {
        text: '',
        attachments: [{ kind: 'file', fileKey, fileName, video: true }],
        unsupported: [],
      };
    }
    case 'post': {
      return parsePost(c);
    }
    case 'sticker':
    case 'location':
    case 'share_chat':
    case 'share_user':
    case 'system': {
      return EMPTY_RESULT;
    }
    case 'card':
    case 'interactive': {
      return parseInteractive(c);
    }
    default: {
      return {
        text: '',
        attachments: [],
        unsupported: [{ type: msgType, label: `未知类型 ${msgType}` }],
      };
    }
  }
}

function parsePost(c: Record<string, unknown>): ParsedIncoming {
  const title = typeof c.title === 'string' ? c.title.trim() : '';
  const lines: string[] = [];
  const attachments: AttachmentRef[] = [];
  const unsupported: UnsupportedEntry[] = [];

  if (title) lines.push(title);

  const content = Array.isArray(c.content) ? c.content : [];
  for (const para of content) {
    if (!Array.isArray(para)) continue;
    const lineParts: string[] = [];
    for (const node of para) {
      if (!node || typeof node !== 'object') continue;
      const n = node as Record<string, unknown>;
      const tag = typeof n.tag === 'string' ? n.tag : '';
      const text = typeof n.text === 'string' ? n.text : '';
      switch (tag) {
        case 'text':
        case 'md':
        case 'a':
        case 'code_inline':
        case 'code_block':
          if (text) lineParts.push(text);
          break;
        case 'img': {
          const imageKey = typeof n.image_key === 'string' ? n.image_key : '';
          if (imageKey) attachments.push({ kind: 'image', imageKey });
          break;
        }
        case 'media': {
          const fileKey = typeof n.file_key === 'string' ? n.file_key : '';
          const fileName =
            typeof n.file_name === 'string' && n.file_name ? n.file_name : '视频.mp4';
          if (fileKey) {
            attachments.push({ kind: 'file', fileKey, fileName, video: true });
          } else {
            unsupported.push({
              type: 'post.media',
              label: `视频文件 ${fileName}`,
            });
          }
          break;
        }
        default:
          break;
      }
    }
    if (lineParts.length > 0) lines.push(lineParts.join(''));
  }

  return {
    text: lines.join('\n').trim(),
    attachments,
    unsupported,
  };
}

function parseInteractive(c: Record<string, unknown>): ParsedIncoming {
  const parts: string[] = [];
  const body = c.body;
  if (body && typeof body === 'object') {
    const elements = (body as Record<string, unknown>).elements;
    if (Array.isArray(elements)) collectCardElementText(elements, parts);
  }
  if (Array.isArray(c.elements)) collectCardElementText(c.elements, parts);
  const text = parts.join('\n').trim();
  if (!text) return EMPTY_RESULT;
  return { text, attachments: [], unsupported: [] };
}

function collectCardElementText(elements: unknown[], parts: string[]): void {
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    const n = el as Record<string, unknown>;
    const tag = typeof n.tag === 'string' ? n.tag : '';
    if (tag === 'markdown') {
      const content = typeof n.content === 'string' ? n.content.trim() : '';
      if (content) parts.push(content);
      continue;
    }
    if (tag === 'img') {
      parts.push('[图片]');
      continue;
    }
    if (tag === 'div') {
      const textObj = n.text;
      if (textObj && typeof textObj === 'object') {
        const content = (textObj as Record<string, unknown>).content;
        if (typeof content === 'string' && content.trim()) parts.push(content.trim());
      }
      continue;
    }
    if (tag === 'action') continue;
  }
}
