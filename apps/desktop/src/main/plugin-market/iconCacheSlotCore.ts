import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { PLUGIN_MARKET_ICON_MAX_BYTES } from './serverIconCache.js';

const MAX_HEADER = 512;
export const ICON_SLOT_LIMIT = PLUGIN_MARKET_ICON_MAX_BYTES + MAX_HEADER + 36;
const keyPattern = /^plugin-market-icon:(full|thumb):([0-9a-f]{64})$/;

export function iconDigest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createIconSlotCodec(owner: string, secret: Uint8Array) {
  if (!owner || secret.byteLength < 32) throw new Error('Icon cache identity unavailable');
  const key = Buffer.from(secret);
  const partition = iconDigest(owner);
  function mac(domain: string, body: Uint8Array) {
    return createHmac('sha256', key).update(domain).update('\0').update(partition).update(body).digest();
  }
  function image(cacheKey: string, bytes: Buffer) {
    const match = keyPattern.exec(cacheKey);
    if (!match || bytes.length === 0 || bytes.length > PLUGIN_MARKET_ICON_MAX_BYTES) return null;
    const digest = iconDigest(bytes);
    const mime = sniffMediaMime(bytes);
    if (!mime?.startsWith('image/') || (match[1] === 'full' && match[2] !== digest)) return null;
    return { digest, mime };
  }
  return {
    partition,
    name(cacheKey: string) {
      if (!keyPattern.test(cacheKey)) throw new Error('Invalid icon slot key');
      return iconDigest(partition + '\0' + cacheKey) + '.icon';
    },
    seal(cacheKey: string, input: Uint8Array) {
      const bytes = Buffer.from(input);
      const info = image(cacheKey, bytes);
      if (!info) throw new Error('Invalid icon payload');
      const header = Buffer.from(JSON.stringify([1, partition, cacheKey, bytes.length, info.digest, info.mime, randomUUID()]));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      const body = Buffer.concat([length, header, bytes]);
      return { slot: Buffer.concat([body, mac('slot', body)]), url: 'data:' + info.mime + ';base64,' + bytes.toString('base64') };
    },
    open(cacheKey: string, slot: Buffer) {
      if (slot.length < 37 || slot.length > ICON_SLOT_LIMIT) return null;
      const length = slot.readUInt32BE();
      const body = slot.subarray(0, -32);
      if (length > MAX_HEADER || length + 4 >= body.length || !timingSafeEqual(mac('slot', body), slot.subarray(-32))) return null;
      const bytes = body.subarray(4 + length);
      const info = image(cacheKey, bytes);
      if (!info) return null;
      try {
        const fields: unknown = JSON.parse(body.subarray(4, 4 + length).toString());
        if (!Array.isArray(fields) || fields.length !== 7 || fields[0] !== 1 || fields[1] !== partition ||
          fields[2] !== cacheKey || fields[3] !== bytes.length || fields[4] !== info.digest || fields[5] !== info.mime) return null;
      } catch { return null; }
      return 'data:' + info.mime + ';base64,' + bytes.toString('base64');
    },
    signRecord(fields: string[]) {
      const bytes = Buffer.from(JSON.stringify(fields));
      return JSON.stringify([fields, mac('transaction', bytes).toString('hex')]) + '\n';
    },
    readRecord(line: string): string[] | null {
      try {
        const [fields, tag] = JSON.parse(line);
        if (!Array.isArray(fields) || !fields.every(item => typeof item === 'string') ||
            typeof tag !== 'string' || !/^[a-f0-9]{64}$/.test(tag)) return null;
        return timingSafeEqual(mac('transaction', Buffer.from(JSON.stringify(fields))), Buffer.from(tag, 'hex')) ? fields : null;
      } catch { return null; }
    },
  };
}
