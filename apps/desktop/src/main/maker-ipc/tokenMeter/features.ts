/**
 * 8 类字符特征 + 请求体渲染器（工具载荷折叠 Token 计量）。
 *
 * 分类口径与离线先验拟合脚本逐码点一致（toolfold-token-est/common.py）：
 * 按 Unicode 码点计数（代理对算 1 个码点），空白集为 Unicode 空白
 * （不含 U+001C–U+001F），数字仅 ASCII 0-9，标点为 ASCII 可打印区
 * 内非字母数字字符。先验系数是在该口径下拟合的；改口径必须重拟合。
 */

export const FEATURE_KEYS = [
  'han',
  'kana',
  'hangul',
  'latin',
  'digits',
  'ws',
  'punct',
  'other',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type FeatureCounts = Record<FeatureKey, number>;

/** 拟合与渲染规则版本：两者任一变化，路由系数作废重拟合。 */
export const TOKEN_METER_RENDER_VERSION = 1;

export function emptyFeatureCounts(): FeatureCounts {
  return { han: 0, kana: 0, hangul: 0, latin: 0, digits: 0, ws: 0, punct: 0, other: 0 };
}

export function addFeatureCounts(target: FeatureCounts, source: FeatureCounts): void {
  for (const key of FEATURE_KEYS) target[key] += source[key];
}

export function featureVector(counts: FeatureCounts): number[] {
  return FEATURE_KEYS.map((key) => counts[key]);
}

function classifyCodePoint(cp: number, counts: FeatureCounts): void {
  // 空白：Python \s 的精确集合（\t\n\v\f\r 空格 U+0085 U+00A0 与 Unicode 空白）。
  if (
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x20 ||
    cp === 0x85 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  ) {
    counts.ws += 1;
    return;
  }
  if (cp >= 0x30 && cp <= 0x39) {
    counts.digits += 1;
    return;
  }
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
    counts.latin += 1;
    return;
  }
  if (cp >= 0x21 && cp < 0x7f) {
    counts.punct += 1;
    return;
  }
  if (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ffff) ||
    (cp >= 0x30000 && cp <= 0x3ffff)
  ) {
    counts.han += 1;
    return;
  }
  if (
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x31f0 && cp <= 0x31ff) ||
    (cp >= 0xff65 && cp <= 0xff9f)
  ) {
    counts.kana += 1;
    return;
  }
  if (
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f)
  ) {
    counts.hangul += 1;
    return;
  }
  if (cp >= 0xc0 && cp <= 0x24f) {
    counts.latin += 1;
    return;
  }
  counts.other += 1;
}

export function countFeatureChars(counts: FeatureCounts, text: string): void {
  const length = text.length;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        classifyCodePoint((code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000, counts);
        i += 2;
        continue;
      }
    }
    classifyCodePoint(code, counts);
    i += 1;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countUnknown(counts: FeatureCounts, value: unknown): void {
  try {
    countFeatureChars(counts, JSON.stringify(value) ?? '');
  } catch {
    // 循环引用等不可序列化内容：跳过（宁可漏计不可崩溃）。
  }
}

/** 递归统计消息内容块（text / thinking / tool 调用与结果 / 未知块整体序列化）。 */
function walkContent(counts: FeatureCounts, content: unknown): void {
  if (content === null || content === undefined) return;
  if (typeof content === 'string') {
    countFeatureChars(counts, content);
    return;
  }
  if (Array.isArray(content)) {
    for (const item of content) walkContent(counts, item);
    return;
  }
  if (isRecord(content)) {
    const kind = content.type;
    if (typeof kind === 'string') {
      if ((kind === 'text' || kind === 'thinking') && typeof content[kind] === 'string') {
        countFeatureChars(counts, content[kind] as string);
        return;
      }
      if (kind === 'tool_use' || kind === 'toolCall') {
        if (typeof content.name === 'string') countFeatureChars(counts, content.name);
        countUnknown(counts, content.input ?? content.arguments);
        return;
      }
      if (kind === 'tool_result') {
        walkContent(counts, content.content);
        return;
      }
    }
    // OpenAI 风格 tool_calls：{function:{name, arguments}}
    const fn = content.function;
    if (isRecord(fn)) {
      if (typeof fn.name === 'string') countFeatureChars(counts, fn.name);
      if (typeof fn.arguments === 'string') countFeatureChars(counts, fn.arguments);
      return;
    }
    countUnknown(counts, content);
    return;
  }
  countUnknown(counts, content);
}

function walkMessage(counts: FeatureCounts, message: unknown): void {
  if (!isRecord(message)) {
    countUnknown(counts, message);
    return;
  }
  if (typeof message.role === 'string') countFeatureChars(counts, message.role);
  walkContent(counts, message.content);
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) walkContent(counts, call);
  }
}

/**
 * 对真实发送体（JSON 请求对象）做一次渲染 + 特征统计。
 *
 * 计入：system（字符串或文本块数组）、tools 工具定义、messages 逐条
 * （角色名 + 正文 + 工具调用参数 + 工具结果正文）。消息框架、角色标记、
 * 工具调用结构因此都在特征里，两侧相减时逐条抵消。
 */
export function featureCountsOfRequestBody(body: unknown): FeatureCounts {
  const counts = emptyFeatureCounts();
  if (!isRecord(body)) return counts;
  const system = body.system;
  if (typeof system === 'string') {
    countFeatureChars(counts, system);
  } else if (Array.isArray(system)) {
    for (const block of system) {
      if (isRecord(block) && typeof block.text === 'string') countFeatureChars(counts, block.text);
      else if (typeof block === 'string') countFeatureChars(counts, block);
    }
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) countUnknown(counts, tool);
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) walkMessage(counts, message);
  }
  return counts;
}
