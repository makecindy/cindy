export function requestImageRejection(input: string): number | null | undefined {
  const text = input.slice(0, 4096).toLowerCase();
  if (/unsupported image|image format|does not support images?|context (?:length|window)|prompt is too long|input is too long/.test(text)) return;
  const quantity = /(?:图片|图像)(?:的)?(?:数量|张数)\s*(?:已)?(?:超出|超过|超限|超上限|不能超过)|(?:图片|图像)过多/.test(text);
  const tooMany = /\btoo many images\b/.test(text);
  const explicit = /(?:每次|单次|单个|本次)?请求[^。\n]{0,16}最多(?:允许|支持|包含|上传)?\s*\d+\s*张(?:图片|图像)/.test(text);
  if ((quantity || explicit || tooMany || /maximum number of images/.test(text)) && /每(?:分钟|秒|小时|天)|per (?:minute|second|hour|day)/.test(text)) return;
  const count = text.match(/\bimage count \d{1,16} exceeds limit (\d{1,15}) per request\b/)
    ?? text.match(/maximum number of images(?: allowed)?(?: per request)?(?: is| of)?[\s(:=]{1,16}(\d{1,15})\b/)
    ?? text.match(/(?:at most|maximum(?: of)?)\s+(\d{1,15}) images per request\b/)
    ?? (tooMany ? text.match(/\b(?:max(?:imum)?|limit)(?: is| of)?[\s(:=]{1,16}(\d{1,15})\b(?!\s*(?:kb|mb|bytes))/) : null)
    ?? (quantity || explicit ? text.match(/(?:最多(?:允许|支持|包含|上传)?|上限|限制|不能超过)(?:为)?[\s：:（(]{0,12}(\d{1,15})\s*张/) : null);
  if (count) return Number(count[1]);
  if (quantity || tooMany || /(?:exceeded|exceeds) (?:the )?maximum number of images/.test(text)) return null;
}

export function projectRequestImages(
  payload: unknown, high: number | undefined,
  preserve: (data: string | Uint8Array, mime: string) => string,
) {
  type Row = Record<string, unknown>;
  const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
  const root = object(payload) ? payload : {};
  const google = Array.isArray(root.contents);
  const responses = Array.isArray(root.input);
  const key = google ? 'contents' : responses ? 'input' : 'messages';
  const messages = root[key];
  if (!Array.isArray(messages)) return { payload, images: 0 };
  let images = 0;
  let remove = 0;
  const visit = (list: unknown[], rewrite: boolean, notices?: string[]): unknown[] => {
    const next: unknown[] = [];
    for (const block of list) {
      if (!object(block)) { next.push(block); continue; }
      const source = object(block.source) ? block.source : object(block.inlineData) ? block.inlineData
        : object(block.fileData) ? block.fileData : undefined;
      const mime = source?.media_type ?? source?.mimeType;
      const bedrock = object(block.image) ? block.image : undefined;
      if (block.type === 'image' || block.type === 'input_image' || block.type === 'image_url'
        || bedrock || (typeof mime === 'string' && mime.startsWith('image/'))) {
        if (!rewrite) {
          images++;
          if (high !== undefined && images > high) {
            const keep = Math.min(high, Math.max(1, Math.floor(high * 0.44)));
            remove += images - keep;
            images = keep;
          }
        } else if (remove > 0) {
          const url = object(block.image_url) ? block.image_url.url : block.image_url;
          const match = typeof url === 'string' && /^data:(image\/[\w.+-]+);base64,/.exec(url);
          const data = match ? String(url).slice(match[0].length)
            : bedrock && object(bedrock.source) ? bedrock.source.bytes : source?.data;
          const type = match ? match[1] : bedrock ? 'image/' + bedrock.format : mime;
          if ((typeof data !== 'string' && !(data instanceof Uint8Array)) || typeof type !== 'string') {
            throw new Error('Cannot preserve this image reference. Check the image limit or compact the conversation.');
          }
          const text = preserve(data, type);
          remove--;
          if (notices) notices.push(text);
          else next.push(google || bedrock ? { text } : { type: responses ? 'input_text' : 'text', text });
          continue;
        }
      } else if (google && object(block.functionResponse) && Array.isArray(block.functionResponse.parts)) {
        const hints: string[] = [];
        const parts = visit(block.functionResponse.parts, rewrite, hints);
        if (hints.length) {
          const response = { ...block.functionResponse };
          if (parts.length) response.parts = parts;
          else delete response.parts;
          next.push({ ...block, functionResponse: response }, ...hints.map(text => ({ text })));
          continue;
        }
      } else {
        const field = google ? 'parts' : responses && (block.type === 'function_call_output'
          || block.type === 'custom_tool_call_output') ? 'output' : 'content';
        const parent = object(block.toolResult) ? block.toolResult : block;
        const children = parent[field];
        if (Array.isArray(children)) {
          const items = visit(children, rewrite);
          if (rewrite) {
            const changed = { ...parent, [field]: items };
            next.push(parent === block ? changed : { ...block, toolResult: changed });
            continue;
          }
        }
      }
      next.push(block);
    }
    return next;
  };
  visit(messages, false);
  return { payload: remove ? { ...root, [key]: visit(messages, true) } : payload, images };
}
