import { randomBytes } from 'node:crypto';
import { createWriteStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { migrationNativeContext } from './migrationNativeContext.js';

export type TranscriptRewrite = {
  context: ReturnType<typeof migrationNativeContext>;
  agent: 'cc' | 'codex';
} | { agent: 'pi'; sessionId: string; cwd: string }
  | { agent: 'codex-provider'; modelProvider: string };

const NEWLINE = Buffer.from('\n');

class TranscriptLines extends Transform {
  private carry: Buffer[] = [];
  private firstLine = true;

  constructor(private readonly rewrite: TranscriptRewrite) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.carry.push(chunk.subarray(start, end));
      this.push(this.takeLine());
      this.push(NEWLINE);
      start = end + 1;
    }
    if (start < chunk.length) this.carry.push(Buffer.from(chunk.subarray(start)));
    done();
  }

  override _flush(done: (error?: Error) => void) {
    if (this.carry.length) this.push(this.takeLine());
    done();
  }

  private takeLine(): Buffer {
    const bytes = this.carry.length === 1 ? this.carry[0] : Buffer.concat(this.carry);
    this.carry = [];
    const firstLine = this.firstLine;
    this.firstLine = false;
    if (this.rewrite.agent === 'pi') {
      if (!firstLine) return bytes;
      try {
        const header = JSON.parse(bytes.toString('utf8'));
        if (header?.type === 'session') {
          return Buffer.from(JSON.stringify({ ...header, id: this.rewrite.sessionId, cwd: this.rewrite.cwd }));
        }
      } catch { }
      return bytes;
    }
    if (this.rewrite.agent === 'codex-provider') {
      if (!firstLine) return bytes;
      try {
        const meta = JSON.parse(bytes.toString('utf8'));
        if (meta?.type === 'session_meta' && meta.payload && typeof meta.payload === 'object') {
          return Buffer.from(JSON.stringify({
            ...meta,
            payload: { ...meta.payload, model_provider: this.rewrite.modelProvider },
          }));
        }
      } catch { }
      return bytes;
    }
    const { context, agent } = this.rewrite;
    if (!context.mayRewrite(bytes)) return bytes;
    return Buffer.from(context.line(bytes.toString('utf8'), agent));
  }
}

export async function writeMigratedTranscript(
  source: Readable,
  target: string,
  rewrite: TranscriptRewrite | null,
  assertStillValid?: () => void,
): Promise<void> {
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const steps = rewrite ? [new TranscriptLines(rewrite)] : [];
    await pipeline(source, ...steps, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    assertStillValid?.();
    try {
      await fsp.rename(temp, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EEXIST') throw error;
      await fsp.rm(target, { force: true });
      await fsp.rename(temp, target);
    }
    try {
      assertStillValid?.();
    } catch (error) {
      await fsp.rm(target, { force: true });
      throw error;
    }
  } finally {
    await fsp.rm(temp, { force: true });
  }
}
