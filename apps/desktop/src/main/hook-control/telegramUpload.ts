import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { TELEGRAM_UPLOAD_CHUNK, TELEGRAM_UPLOAD_LIMIT } from '@cindy/slack-hook-protocol';

export type TelegramUpload = (
  source: string | Buffer, progress?: (percent: number) => void, check?: () => void,
) => Promise<string>;

export function createTelegramUpload(
  transmit: (requestId: string, frame: Buffer) => Promise<'ok' | 'retry' | 'failed'>,
): TelegramUpload {
  return async (source, progress, check) => {
    check?.();
    const initial = typeof source === 'string' ? await stat(source, { bigint: true }) : null;
    if (initial && !initial.isFile()) throw new Error('UPLOAD_NOT_FILE');
    const file = typeof source === 'string'
      ? await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) : null;
    try {
      const info = await file?.stat({ bigint: true });
      if (info && (!info.isFile() || info.dev !== initial?.dev || info.ino !== initial.ino)) throw new Error('UPLOAD_CHANGED');
      const size = info ? Number(info.size) : source.length;
      if (!size || size > TELEGRAM_UPLOAD_LIMIT) throw new Error('UPLOAD_SIZE');
      const id = randomUUID();
      let reported = -1;
      for (let offset = 0; offset < size; offset += TELEGRAM_UPLOAD_CHUNK) {
        check?.();
        const length = Math.min(TELEGRAM_UPLOAD_CHUNK, size - offset);
        const frame = Buffer.alloc(84 + length);
        frame.write('CTG1');
        frame.write(id, 40);
        frame.writeUInt32BE(size, 76);
        frame.writeUInt32BE(offset, 80);
        if (file) {
          const { bytesRead } = await file.read(frame, 84, length, offset);
          if (bytesRead !== length) throw new Error('UPLOAD_CHANGED');
        } else if (Buffer.isBuffer(source)) source.copy(frame, 84, offset, offset + length);
        for (let attempt = 0; ; attempt++) {
          check?.();
          const requestId = randomUUID();
          frame.write(requestId, 4);
          const result = await transmit(requestId, frame);
          if (result === 'ok') break;
          if (result !== 'retry' || attempt >= 2) throw new Error('UPLOAD_FAILED');
        }
        const percent = Math.floor((offset + length) * 100 / size);
        if (percent === 100 || percent >= reported + 10) {
          reported = percent;
          progress?.(percent);
        }
      }
      if (file && (await file.stat({ bigint: true })).mtimeNs !== info?.mtimeNs) throw new Error('UPLOAD_CHANGED');
      check?.();
      return id;
    } finally {
      await file?.close();
    }
  };
}
