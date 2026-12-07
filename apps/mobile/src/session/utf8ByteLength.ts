/**
 * UTF-8 字节数(体积上限的真实口径)。`string.length` 是 UTF-16 code unit 数,
 * 中文在 AsyncStorage 实际落盘的 UTF-8 里占 3 字节,直接比 length 会低估至 3 倍。
 * 不用 Blob/TextEncoder:两者在 RN/Hermes 与 node 测试环境的可用性不一致,
 * 手算编码宽度零依赖且可单测。
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i)!;
    if (code > 0xffff) i += 1; // surrogate pair 占两个 code unit
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}
