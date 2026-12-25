const BYTES_KEY = '__cindyAotBytes';
const BIGINT_KEY = '__cindyAotBigInt';

export function encodeAotMessage(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return { [BIGINT_KEY]: item.toString() };
    if (item instanceof Uint8Array) {
      return { [BYTES_KEY]: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') };
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as { type?: unknown; data?: unknown };
      if (record.type === 'Buffer' && Array.isArray(record.data)) {
        return { [BYTES_KEY]: Buffer.from(record.data).toString('base64') };
      }
    }
    return item;
  });
}

export function decodeAotMessage(line: string): unknown {
  return JSON.parse(line, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 1) return item;
    if (keys[0] === BYTES_KEY && typeof record[BYTES_KEY] === 'string') {
      return new Uint8Array(Buffer.from(record[BYTES_KEY], 'base64'));
    }
    if (keys[0] === BIGINT_KEY && typeof record[BIGINT_KEY] === 'string') {
      return BigInt(record[BIGINT_KEY]);
    }
    return item;
  });
}
