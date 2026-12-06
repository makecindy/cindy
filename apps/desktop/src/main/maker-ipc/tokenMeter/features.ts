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

/**
 * 不参与特征的签名载荷。注意别跳过 `data`：工具参数里常有同名键（终端输入、
 * 文件内容），那是正文的一部分；二进制载荷按块类型（image/inlineData）整块跳过。
 */
export const SKIP_KEYS = new Set(['signature', 'thinking_signature', 'cache_control']);

/** 整串保留占位符（`__cindy_retained__:<16hex>`），与宿主 retention 的铸造格式一致。 */
const RETAINED_TOKEN_RE = /^__cindy_retained__:[0-9a-f]{16}$/;

/**
 * 字符串值的占位符还原回调，三态：
 * - `undefined`：不是占位符（或无需还原），调用方照常统计该字符串；
 * - `null`：是占位符但还原不全（样本将被丢弃，不再统计该串）；
 * - `FeatureCounts`：占位符已还原，以缓存的计数替换原串统计。
 */
export type FeatureCountsResolver = (value: string) => FeatureCounts | null | undefined;

function countText(
  counts: FeatureCounts,
  text: string,
  resolve: FeatureCountsResolver | undefined,
): void {
  if (resolve) {
    const resolved = resolve(text);
    if (resolved === null) return;
    if (resolved) {
      addFeatureCounts(counts, resolved);
      return;
    }
  }
  countFeatureChars(counts, text);
}

/**
 * 严格 data URI 判定（RFC 2397）：`data:` 后 256 字符内出现逗号，且逗号前只含
 * 媒体类型字符集（type/subtype;param，含空媒体类型）。正文里以 "data:" 开头的
 * 普通讨论文本（代码示例、说明文字）不再被整串误跳过（Codex 第 18 轮）。
 */
export function isDataUri(value: string): boolean {
  if (!value.startsWith('data:')) return false;
  const comma = value.indexOf(',');
  if (comma < 5 || comma > 256) return false;
  for (let i = 5; i < comma; i++) {
    const code = value.charCodeAt(i);
    const isAlnum =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39);
    const isMediaType =
      code === 0x2b ||
      code === 0x2f ||
      code === 0x3b ||
      code === 0x2e ||
      code === 0x3d ||
      code === 0x3a ||
      code === 0x2d;
    if (!isAlnum && !isMediaType) return false;
  }
  return true;
}

/** countUnknown / countUnknownAsync 共用的序列化口径：跳过键名与 data: URI。 */
const SKIP_REPLACER = (key: string, item: unknown): unknown => {
  if (SKIP_KEYS.has(key)) return undefined;
  if (typeof item === 'string' && isDataUri(item)) return undefined;
  return item;
};

function serializeUnknownValue(value: unknown): string {
  return JSON.stringify(value, SKIP_REPLACER) ?? '';
}

/**
 * 大对象的分块序列化：输出与 JSON.stringify(value, SKIP_REPLACER) 逐字节一致，
 * 每累积约一个分片长度的输出就向事件循环让步一次，避免多 MB 的未知块整块阻塞主循环。
 * 只有普通对象/数组走装配路径；叶子（标量、带 toJSON 的对象、非普通对象）
 * 交给原生 stringify，replacer 照常递归生效。BigInt 等不可序列化值照原生一样抛错。
 */
export async function serializeUnknownValueAsync(value: unknown): Promise<string> {
  let out = '';
  let sinceYield = 0;
  const push = (chunk: string): void => {
    out += chunk;
    sinceYield += chunk.length;
  };
  // 让步判据必须用序列化自身的输出计数：遍历层的 maybeYield 阈值只在计数路径推进，
  // 序列化阶段不计数，复用它会让多 MB 装配循环整块阻塞主循环。
  const breathe = async (): Promise<void> => {
    if (sinceYield >= TOKEN_METER_SLICE_CHARS) {
      sinceYield = 0;
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
  };
  const serializeChild = async (replaced: unknown): Promise<void> => {
    if (replaced === null) {
      push('null');
      return;
    }
    const rawType = typeof replaced;
    if (rawType === 'string' || rawType === 'number' || rawType === 'boolean') {
      // 直接对 replaced 做 typeof 判断：经变量中转的别名判断不参与 TS 的类型窄化。
      if (typeof replaced === 'string') {
        await pushStringLeaf(replaced);
      } else {
        const leaf = JSON.stringify(replaced, SKIP_REPLACER);
        if (leaf !== undefined) push(leaf);
      }
      return;
    }
    if (Array.isArray(replaced)) {
      push('[');
      for (let i = 0; i < replaced.length; i++) {
        if (i > 0) push(',');
        const item = SKIP_REPLACER(String(i), replaced[i]);
        if (item === undefined || typeof item === 'function') push('null');
        else await serializeChild(item);
        await breathe();
      }
      push(']');
      return;
    }
    const proto = Object.getPrototypeOf(replaced);
    const hasToJSON =
      typeof replaced === 'object' &&
      typeof (replaced as { toJSON?: unknown }).toJSON === 'function';
    if (
      typeof replaced === 'object' &&
      replaced !== null &&
      !hasToJSON &&
      (proto === Object.prototype || proto === null)
    ) {
      push('{');
      let first = true;
      const record = replaced as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const item = SKIP_REPLACER(key, record[key]);
        if (item === undefined || typeof item === 'function') continue;
        if (!first) push(',');
        first = false;
        push(`${JSON.stringify(key)}:`);
        await serializeChild(item);
        await breathe();
      }
      push('}');
      return;
    }
    // 非普通对象、带 toJSON 的对象等叶子交给原生 stringify；超大输出再分片推送。
    const leaf = JSON.stringify(replaced, SKIP_REPLACER);
    if (leaf !== undefined) {
      for (let i = 0; i < leaf.length; i += TOKEN_METER_SLICE_CHARS) {
        push(leaf.slice(i, i + TOKEN_METER_SLICE_CHARS));
        await breathe();
      }
    }
  };
  // 字符串叶子必须先按原文切片、再逐片转义：JSON.stringify(多 MB 字符串) 本身就是
  // 一次同步的全串扫描，转义后再切片等于没有让步。逐片转义后剥掉中间片的首尾引号再拼接，
  // 与整串转义逐字节等价（整串只保留一对引号）。切点避开代理对。
  const pushStringLeaf = async (text: string): Promise<void> => {
    let from = 0;
    let first = true;
    while (from < text.length) {
      let to = Math.min(from + TOKEN_METER_SLICE_CHARS, text.length);
      const code = text.charCodeAt(to - 1);
      if (to < text.length && code >= 0xd800 && code <= 0xdbff) to -= 1;
      const escaped = JSON.stringify(text.slice(from, to), SKIP_REPLACER) ?? '""';
      const inner = escaped.slice(1, -1);
      push(first ? `"${inner}` : inner);
      first = false;
      await breathe();
      from = to;
    }
    if (text.length === 0) push('""');
    else push('"');
  };
  const root = SKIP_REPLACER('', value);
  if (root === undefined || typeof root === 'function') return '';
  await serializeChild(root);
  return out;
}

function countUnknown(
  counts: FeatureCounts,
  value: unknown,
  resolve: FeatureCountsResolver | undefined,
): void {
  try {
    if (resolve) {
      const prepared = prepareUnknownValue(counts, value, resolve);
      // 占位符还原不全：样本将被丢弃，不再计字符（fail closed）。
      if (prepared.unresolved) return;
      countText(counts, serializeUnknownValue(prepared.value), resolve);
      return;
    }
    countText(counts, serializeUnknownValue(value), resolve);
  } catch {
    // 循环引用等不可序列化内容：跳过（宁可漏计不可崩溃）。
  }
}

/**
 * 深扫 unknown 块里的整串保留占位符（如 Gemini functionResponse 的嵌套结果串）：
 * 还原成功的计入原文特征并在副本中置空（字面量不再计入 JSON，两侧对称），
 * 返回 `unresolved: true` 表示存在还原不全的占位符（调用方 fail closed）。
 * 不改入参：请求体对象在旁路里只读，序列化前需要置空时走浅拷贝路径。
 */
function prepareUnknownValue(
  counts: FeatureCounts,
  value: unknown,
  resolve: FeatureCountsResolver,
): { value: unknown; unresolved: boolean } {
  if (typeof value === 'string') {
    if (!RETAINED_TOKEN_RE.test(value)) return { value, unresolved: false };
    const resolved = resolve(value);
    // undefined（非占位符或已剪除条目，按字面量计入）与 null（还原不全，样本
    // fail-closed）是两种不同的失败语义（Codex round-26）：一律当成 unresolved
    // 会把一个陈旧回声毒死成整轮 unfilled。
    if (resolved === null) return { value, unresolved: true };
    if (resolved) {
      addFeatureCounts(counts, resolved);
      return { value: '', unresolved: false };
    }
    return { value, unresolved: false };
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    let unresolved = false;
    for (let i = 0; i < value.length; i += 1) {
      const item = prepareUnknownValue(counts, value[i], resolve);
      unresolved ||= item.unresolved;
      if (item.value !== value[i] && copy === null) {
        copy = value.slice(0, i);
      }
      if (copy !== null) copy.push(item.value);
    }
    return { value: copy ?? value, unresolved };
  }
  if (value && typeof value === 'object') {
    let copy: Record<string, unknown> | null = null;
    let unresolved = false;
    for (const [key, item] of Object.entries(value)) {
      // SKIP_KEYS 与序列化/预热/走查同口径（Codex round-26）：排除键里的占位符
      // 不解析、不置空——序列化时 SKIP_REPLACER 会丢弃它们。否则一个本应排除的
      // signature 字段会让整块 unresolved、fail-closed 丢掉整轮计量。
      if (SKIP_KEYS.has(key)) continue;
      const prepared = prepareUnknownValue(counts, item, resolve);
      unresolved ||= prepared.unresolved;
      if (prepared.value !== item && copy === null) {
        copy = { ...(value as Record<string, unknown>) };
      }
      if (copy !== null) copy[key] = prepared.value;
    }
    return { value: copy ?? value, unresolved };
  }
  return { value, unresolved: false };
}

/** 让步预算：节点数或字符数任一超限就交还一次事件循环（开销可忽略）。 */
const WALK_YIELD_NODES = 2048;

/**
 * 与同步版完全相同的可达性、SKIP_KEYS 过滤与置空语义，仅按节点预算让步
 * （Codex round-27）：near-limit unknown 块（如 Gemini functionResponse 的大数组）
 * 的纯同步预处理会在第一个 await 之前独占主循环；叶子是短字符串时字符阈值
 * 永不触发，所以节点数与字符数并联计账，计数点覆盖每个叶子。
 */
async function prepareUnknownValueAsync(
  counts: FeatureCounts,
  value: unknown,
  resolve: FeatureCountsResolver,
  maybeYield: () => Promise<void>,
  state: { nodes: number },
): Promise<{ value: unknown; unresolved: boolean }> {
  if (typeof value === 'string') {
    await maybeYield();
    if (!RETAINED_TOKEN_RE.test(value)) return { value, unresolved: false };
    const resolved = resolve(value);
    if (resolved === null) return { value, unresolved: true };
    if (resolved) {
      addFeatureCounts(counts, resolved);
      return { value: '', unresolved: false };
    }
    return { value, unresolved: false };
  }
  state.nodes += 1;
  if (state.nodes >= WALK_YIELD_NODES) {
    state.nodes = 0;
    await maybeYield();
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    let unresolved = false;
    for (let i = 0; i < value.length; i += 1) {
      const item = await prepareUnknownValueAsync(counts, value[i], resolve, maybeYield, state);
      unresolved ||= item.unresolved;
      if (item.value !== value[i] && copy === null) {
        copy = value.slice(0, i);
      }
      if (copy !== null) copy.push(item.value);
    }
    return { value: copy ?? value, unresolved };
  }
  if (value && typeof value === 'object') {
    let copy: Record<string, unknown> | null = null;
    let unresolved = false;
    for (const [key, item] of Object.entries(value)) {
      if (SKIP_KEYS.has(key)) continue;
      const prepared = await prepareUnknownValueAsync(counts, item, resolve, maybeYield, state);
      unresolved ||= prepared.unresolved;
      if (prepared.value !== item && copy === null) {
        copy = { ...(value as Record<string, unknown>) };
      }
      if (copy !== null) copy[key] = prepared.value;
    }
    return { value: copy ?? value, unresolved };
  }
  return { value, unresolved: false };
}

const TEXT_BLOCK_TYPES = new Set(['text', 'thinking', 'input_text', 'output_text', 'summary_text']);
const CALL_BLOCK_TYPES = new Set(['tool_use', 'toolCall', 'function_call', 'custom_tool_call']);
const RESULT_BLOCK_TYPES = new Set([
  'tool_result',
  'function_call_output',
  'custom_tool_call_output',
]);
export const MEDIA_BLOCK_TYPES = new Set([
  'image',
  'input_image',
  'image_url',
  'document',
  'audio',
  'input_audio',
  'file',
]);

/**
 * 递归统计内容块。四种线上格式（Anthropic messages、OpenAI Responses、
 * chat completions、Gemini contents）的字段名不同，但都归纳为「文本块 /
 * 调用块 / 结果块 / 媒体块」；未知形状整体序列化，宁可多计不可漏计。
 */
function walkContent(
  counts: FeatureCounts,
  content: unknown,
  resolve: FeatureCountsResolver | undefined,
): void {
  if (content === null || content === undefined) return;
  if (typeof content === 'string') {
    countText(counts, content, resolve);
    return;
  }
  if (Array.isArray(content)) {
    for (const item of content) walkContent(counts, item, resolve);
    return;
  }
  if (isRecord(content)) {
    const kind = typeof content.type === 'string' ? content.type : undefined;
    if (kind && MEDIA_BLOCK_TYPES.has(kind)) return;
    // Gemini 把图片与文件放在没有 type 的 part 里，载荷挂在 inlineData/fileData 下。
    if (
      isRecord(content.inlineData) ||
      isRecord(content.inline_data) ||
      isRecord(content.fileData) ||
      isRecord(content.file_data)
    ) {
      return;
    }
    // Gemini 的文本 part 没有 type，只有一个 text 字段。
    if (kind === undefined && typeof content.text === 'string') {
      countText(counts, content.text, resolve);
      return;
    }
    if (kind && TEXT_BLOCK_TYPES.has(kind)) {
      const text = typeof content.text === 'string' ? content.text : content[kind];
      if (typeof text === 'string') countText(counts, text, resolve);
      else countUnknown(counts, content, resolve);
      // 文本块可能还携带 pid/element_token 等周边字段：逐字段补计，不再漏掉。
      for (const fieldKey of Object.keys(content)) {
        if (fieldKey === 'text' || fieldKey === 'type' || fieldKey === kind) continue;
        // 签名与缓存控制是协议控制字段，不计入正文（与 SKIP_KEYS 口径一致）。
        if (SKIP_KEYS.has(fieldKey)) continue;
        // undefined 字段不进 JSON（与 unknown 口径一致），跳过不计。
        if (content[fieldKey] === undefined) continue;
        countUnknown(counts, content[fieldKey], resolve);
      }
      return;
    }
    if (kind && CALL_BLOCK_TYPES.has(kind)) {
      if (typeof content.name === 'string') countText(counts, content.name, resolve);
      walkContent(counts, content.arguments ?? content.input, resolve);
      return;
    }
    if (kind && RESULT_BLOCK_TYPES.has(kind)) {
      walkContent(counts, content.content ?? content.output, resolve);
      return;
    }
    if (kind === 'reasoning') {
      walkContent(counts, content.summary, resolve);
      walkContent(counts, content.content, resolve);
      return;
    }
    // Gemini：{role, parts:[{text}|{functionCall}|{functionResponse}]}
    if (Array.isArray(content.parts)) {
      for (const part of content.parts) walkContent(counts, part, resolve);
      return;
    }
    if (isRecord(content.functionCall)) {
      countUnknown(counts, content.functionCall, resolve);
      return;
    }
    if (isRecord(content.functionResponse)) {
      countUnknown(counts, content.functionResponse, resolve);
      return;
    }
    // OpenAI 风格 tool_calls：{function:{name, arguments}}
    const fn = content.function;
    if (isRecord(fn)) {
      if (typeof fn.name === 'string') countText(counts, fn.name, resolve);
      if (typeof fn.arguments === 'string') countText(counts, fn.arguments, resolve);
      return;
    }
    countUnknown(counts, content, resolve);
    return;
  }
  countUnknown(counts, content, resolve);
}

function walkMessage(
  counts: FeatureCounts,
  message: unknown,
  resolve: FeatureCountsResolver | undefined,
): void {
  if (!isRecord(message)) {
    countUnknown(counts, message, resolve);
    return;
  }
  if (typeof message.role === 'string') countText(counts, message.role, resolve);
  if (message.content !== undefined) walkContent(counts, message.content, resolve);
  if (Array.isArray(message.parts)) {
    for (const part of message.parts) walkContent(counts, part, resolve);
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) walkContent(counts, call, resolve);
  }
  // Responses 的 input 项（function_call / function_call_output / reasoning）没有
  // role，也没有 content/parts：整项按内容块处理。
  if (
    typeof message.type === 'string' &&
    message.content === undefined &&
    !Array.isArray(message.parts)
  ) {
    walkContent(counts, message, resolve);
  }
}

/** 系统提示词的四种容器名。 */
const SYSTEM_KEYS = ['system', 'instructions', 'systemInstruction', 'system_instruction', 'prompt'];
/** 逐条消息的四种容器名。 */
const MESSAGE_KEYS = ['messages', 'input', 'contents'];

/**
 * 对真实发送体（JSON 请求对象）做一次渲染 + 特征统计。
 *
 * 计入系统提示词、工具定义、逐条消息（正文 + 工具调用参数 + 工具结果正文）与
 * Gemini 的系统指令。四种线上格式共用同一套归纳，所以同一处折叠在哪个 harness
 * 上都能被两侧的相同口径看到。消息框架与角色标记也计入，两侧相减时逐条抵消。
 */
export function featureCountsOfRequestBody(
  body: unknown,
  resolve?: FeatureCountsResolver,
): FeatureCounts {
  const counts = emptyFeatureCounts();
  if (!isRecord(body)) return counts;
  for (const key of SYSTEM_KEYS) {
    if (body[key] !== undefined) walkContent(counts, body[key], resolve);
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) countUnknown(counts, tool, resolve);
  }
  for (const key of MESSAGE_KEYS) {
    const list = body[key];
    // Responses 允许 input 直接是字符串或字符串数组，不是消息对象。
    if (typeof list === 'string') {
      countText(counts, list, resolve);
      continue;
    }
    if (!Array.isArray(list)) continue;
    for (const item of list) walkMessage(counts, item, resolve);
  }
  return counts;
}

/** 主循环让步阈值：每累计这么多字符把事件循环让给待处理的流/IPC 回调。 */
export const TOKEN_METER_SLICE_CHARS = 512_000;

/** 特征计数的总数：每个码点恰好落入一类，总和即已扫描的字符数。 */
export function countsTotalOf(counts: FeatureCounts): number {
  return (
    counts.han +
    counts.kana +
    counts.hangul +
    counts.latin +
    counts.digits +
    counts.ws +
    counts.punct +
    counts.other
  );
}

/**
 * `featureCountsOfRequestBody` 的分片版：接近 4 MiB 上限的正文一次扫描会占住
 * 主循环约 33 ms；让步粒度是消息条目与 512k 字符分片，单条超大字符串也按分片计数，
 * 不再整块占用事件循环。走查决策与同步版逐分支一致，等价性由共享测试向量钉住。
 */

/** 字符串分片计数：每片之间按基线让步，超长字符串不再原子阻塞。 */
export async function countTextAsync(
  counts: FeatureCounts,
  text: string,
  resolve: FeatureCountsResolver | undefined,
  maybeYield: () => Promise<void>,
): Promise<void> {
  for (let from = 0; from < text.length; from += TOKEN_METER_SLICE_CHARS) {
    countText(counts, text.slice(from, from + TOKEN_METER_SLICE_CHARS), resolve);
    await maybeYield();
  }
}

async function countUnknownAsync(
  counts: FeatureCounts,
  value: unknown,
  resolve: FeatureCountsResolver | undefined,
  maybeYield: () => Promise<void>,
): Promise<void> {
  try {
    if (resolve) {
      // 预处理与遍历同口径让步（Codex round-27）：近上限 unknown 块（如 Gemini
      // functionResponse 大数组）的同步递归可长于任何单块计数，先让步再序列化。
      const prepared = await prepareUnknownValueAsync(counts, value, resolve, maybeYield, {
        nodes: 0,
      });
      // 占位符还原不全：样本将被丢弃，不再计字符（fail closed）。
      if (prepared.unresolved) return;
      await countTextAsync(
        counts,
        await serializeUnknownValueAsync(prepared.value),
        resolve,
        maybeYield,
      );
      return;
    }
    await countTextAsync(counts, await serializeUnknownValueAsync(value), resolve, maybeYield);
  } catch {
    // 循环引用等不可序列化内容：跳过（宁可漏计不可崩溃）。
  }
}

async function walkContentAsync(
  counts: FeatureCounts,
  content: unknown,
  resolve: FeatureCountsResolver | undefined,
  maybeYield: () => Promise<void>,
): Promise<void> {
  if (content === null || content === undefined) return;
  if (typeof content === 'string') {
    await countTextAsync(counts, content, resolve, maybeYield);
    return;
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      await walkContentAsync(counts, item, resolve, maybeYield);
      await maybeYield();
    }
    return;
  }
  if (isRecord(content)) {
    const kind = typeof content.type === 'string' ? content.type : undefined;
    if (kind && MEDIA_BLOCK_TYPES.has(kind)) return;
    // Gemini 把图片与文件放在没有 type 的 part 里，载荷挂在 inlineData/fileData 下。
    if (
      isRecord(content.inlineData) ||
      isRecord(content.inline_data) ||
      isRecord(content.fileData) ||
      isRecord(content.file_data)
    ) {
      return;
    }
    // Gemini 的文本 part 没有 type，只有一个 text 字段。
    if (kind === undefined && typeof content.text === 'string') {
      await countTextAsync(counts, content.text, resolve, maybeYield);
      return;
    }
    if (kind && TEXT_BLOCK_TYPES.has(kind)) {
      const text = typeof content.text === 'string' ? content.text : content[kind];
      if (typeof text === 'string') await countTextAsync(counts, text, resolve, maybeYield);
      else await countUnknownAsync(counts, content, resolve, maybeYield);
      for (const fieldKey of Object.keys(content)) {
        if (fieldKey === 'text' || fieldKey === 'type' || fieldKey === kind) continue;
        // 签名与缓存控制是协议控制字段，不计入正文（与 SKIP_KEYS 口径一致）。
        if (SKIP_KEYS.has(fieldKey)) continue;
        // undefined 字段不进 JSON（与 unknown 口径一致），跳过不计。
        if (content[fieldKey] === undefined) continue;
        await countUnknownAsync(counts, content[fieldKey], resolve, maybeYield);
      }
      return;
    }
    if (kind && CALL_BLOCK_TYPES.has(kind)) {
      if (typeof content.name === 'string') {
        await countTextAsync(counts, content.name, resolve, maybeYield);
      }
      await walkContentAsync(counts, content.arguments ?? content.input, resolve, maybeYield);
      return;
    }
    if (kind && RESULT_BLOCK_TYPES.has(kind)) {
      await walkContentAsync(counts, content.content ?? content.output, resolve, maybeYield);
      return;
    }
    if (kind === 'reasoning') {
      await walkContentAsync(counts, content.summary, resolve, maybeYield);
      await walkContentAsync(counts, content.content, resolve, maybeYield);
      return;
    }
    // Gemini：{role, parts:[{text}|{functionCall}|{functionResponse}]}
    if (Array.isArray(content.parts)) {
      for (const part of content.parts) {
        await walkContentAsync(counts, part, resolve, maybeYield);
        await maybeYield();
      }
      return;
    }
    if (isRecord(content.functionCall)) {
      await countUnknownAsync(counts, content.functionCall, resolve, maybeYield);
      return;
    }
    if (isRecord(content.functionResponse)) {
      await countUnknownAsync(counts, content.functionResponse, resolve, maybeYield);
      return;
    }
    // OpenAI 风格 tool_calls：{function:{name, arguments}}
    const fn = content.function;
    if (isRecord(fn)) {
      if (typeof fn.name === 'string') {
        await countTextAsync(counts, fn.name, resolve, maybeYield);
      }
      if (typeof fn.arguments === 'string') {
        await countTextAsync(counts, fn.arguments, resolve, maybeYield);
      }
      return;
    }
    await countUnknownAsync(counts, content, resolve, maybeYield);
    return;
  }
  await countUnknownAsync(counts, content, resolve, maybeYield);
}

async function walkMessageAsync(
  counts: FeatureCounts,
  message: unknown,
  resolve: FeatureCountsResolver | undefined,
  maybeYield: () => Promise<void>,
): Promise<void> {
  if (!isRecord(message)) {
    await countUnknownAsync(counts, message, resolve, maybeYield);
    return;
  }
  if (typeof message.role === 'string') {
    await countTextAsync(counts, message.role, resolve, maybeYield);
  }
  if (message.content !== undefined) {
    await walkContentAsync(counts, message.content, resolve, maybeYield);
  }
  if (Array.isArray(message.parts)) {
    for (const part of message.parts) {
      await walkContentAsync(counts, part, resolve, maybeYield);
      await maybeYield();
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      await walkContentAsync(counts, call, resolve, maybeYield);
      await maybeYield();
    }
  }
  // Responses 的 input 项（function_call / function_call_output / reasoning）没有
  // role，也没有 content/parts：整项按内容块处理。
  if (
    typeof message.type === 'string' &&
    message.content === undefined &&
    !Array.isArray(message.parts)
  ) {
    await walkContentAsync(counts, message, resolve, maybeYield);
  }
}

export async function featureCountsOfRequestBodyAsync(
  body: unknown,
  resolve?: FeatureCountsResolver,
  onSlice?: () => void,
): Promise<FeatureCounts> {
  const counts = emptyFeatureCounts();
  if (!isRecord(body)) return counts;
  let baseline = 0;
  // 节点账本与字符账本并联（Codex round-27）：叶子是短字符串的大体量结构
  // 永远摸不到 512k 字符阈值，节点预算保证遍历无论如何都会周期性让步。
  let nodesSinceYield = 0;
  const maybeYield = async (): Promise<void> => {
    nodesSinceYield += 1;
    const nodesDue = nodesSinceYield >= WALK_YIELD_NODES;
    const charsDue = countsTotalOf(counts) - baseline >= TOKEN_METER_SLICE_CHARS;
    if (!nodesDue && !charsDue) return;
    nodesSinceYield = 0;
    baseline = countsTotalOf(counts);
    onSlice?.();
    await new Promise<void>((step) => setImmediate(step));
  };
  for (const key of SYSTEM_KEYS) {
    if (body[key] !== undefined) await walkContentAsync(counts, body[key], resolve, maybeYield);
  }
  await maybeYield();
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      await countUnknownAsync(counts, tool, resolve, maybeYield);
      await maybeYield();
    }
  }
  await maybeYield();
  for (const key of MESSAGE_KEYS) {
    const list = body[key];
    if (typeof list === 'string') {
      await countTextAsync(counts, list, resolve, maybeYield);
      continue;
    }
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      await walkMessageAsync(counts, item, resolve, maybeYield);
      await maybeYield();
    }
  }
  return counts;
}
