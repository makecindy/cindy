import crypto from 'node:crypto';
import fs from 'node:fs';

export function computeHash(filePath: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { signal });
    stream.on('data', (chunk: string | Buffer) => {
      hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export interface StreamingHasher {
  update(chunk: Buffer): Promise<void>;
  digest(): Promise<string>;
}

export function createStreamingHasher(
  existingPartPath: string | null,
  signal?: AbortSignal,
): StreamingHasher {
  const hash = crypto.createHash('sha256');
  let primed: Promise<void>;

  if (existingPartPath === null) {
    primed = Promise.resolve();
  } else {
    primed = new Promise<void>((resolve, reject) => {
      let priorSize: number;
      try {
        priorSize = fs.statSync(existingPartPath).size;
      } catch (err) {
        reject(err as Error);
        return;
      }
      if (priorSize === 0) {
        resolve();
        return;
      }
      const stream = fs.createReadStream(existingPartPath, {
        signal,
        start: 0,
        end: priorSize - 1,
      });
      stream.on('data', (chunk: string | Buffer) => {
        hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
  }

  void primed.catch(() => {});

  return {
    async update(chunk: Buffer): Promise<void> {
      await primed;
      signal?.throwIfAborted();
      hash.update(chunk);
    },
    async digest(): Promise<string> {
      await primed;
      signal?.throwIfAborted();
      return hash.digest('hex');
    },
  };
}
