import { randomBytes } from 'node:crypto';
import { constants, createWriteStream, promises as fsp, type BigIntStats } from 'node:fs';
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

async function preserveTranscript(target: string, backup: string) {
  try {
    await fsp.link(target, backup);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EXDEV'].includes(code ?? '')) throw error;
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const source = await fsp.open(target, flags).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!source) return false;
  try {
    const opened = await source.stat({ bigint: true });
    const named = await fsp.lstat(target, { bigint: true });
    if (!named.isFile() || !opened.ino || named.ino !== opened.ino || named.dev !== opened.dev) throw Error('Transcript changed');
    const copy = await fsp.open(backup, 'wx', 0o600);
    try {
      await pipeline(source.createReadStream(), copy.createWriteStream());
    } catch (error) {
      await copy.close();
      await fsp.unlink(backup);
      throw error;
    } finally { await copy.close(); }
    return true;
  } finally { await source.close(); }
}

async function restoreTranscript(backup: string, target: string, staged: BigIntStats) {
  const matches = (s: BigIntStats) => s.isFile() && s.dev === staged.dev && s.ino === staged.ino;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!matches(await fsp.lstat(target, { bigint: true }))) throw Error('Transcript changed');
    try {
      await fsp.rename(backup, target);
      return;
    } catch (error) {
      if (!['EPERM', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  const flags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const source = await fsp.open(backup, constants.O_RDONLY | flags);
  try {
    const original = await source.stat({ bigint: true });
    const named = await fsp.lstat(backup, { bigint: true });
    if (!named.isFile() || !original.ino || named.dev !== original.dev || named.ino !== original.ino) throw Error('Transcript backup changed');
    const dest = await fsp.open(target, constants.O_RDWR | flags);
    try {
      const opened = await dest.stat({ bigint: true });
      if (!matches(opened) || opened.nlink !== 1n) throw Error('Transcript changed');
      let copied = 0;
      for await (const chunk of source.createReadStream()) {
        await dest.writeFile(chunk);
        copied += chunk.length;
      }
      if (BigInt(copied) !== original.size) throw Error('Incomplete transcript backup');
      await dest.truncate(copied);
      await dest.sync();
      if (!matches(await fsp.lstat(target, { bigint: true }))) throw Error('Transcript changed');
    } finally { await dest.close(); }
  } finally { await source.close(); }
  await fsp.unlink(backup);
}

export async function writeMigratedTranscript(
  source: Readable,
  target: string,
  rewrite: TranscriptRewrite | null,
  assertStillValid?: () => void,
): Promise<void> {
  assertStillValid?.();
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const steps = rewrite ? [new TranscriptLines(rewrite)] : [];
    await pipeline(source, ...steps, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    const staged = assertStillValid ? await fsp.lstat(temp, { bigint: true }) : null;
    const backup = temp + '.previous';
    let removeBackup = false;
    try {
      if (staged) {
        assertStillValid?.();
        removeBackup = await preserveTranscript(target, backup);
      }
      assertStillValid?.();
      try {
        await fsp.rename(temp, target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EEXIST') throw error;
        assertStillValid?.();
        await fsp.rename(temp, target);
      }
      try {
        assertStillValid?.();
      } catch (error) {
        const hasBackup = removeBackup;
        removeBackup = false;
        const installed = await fsp.lstat(target, { bigint: true });
        if (staged?.ino && installed.dev === staged.dev && installed.ino === staged.ino) {
          if (hasBackup) await restoreTranscript(backup, target, staged);
          else await fsp.unlink(target);
        }
        throw error;
      }
    } finally {
      if (removeBackup) await fsp.unlink(backup);
    }
  } finally {
    await fsp.rm(temp, { force: true });
  }
}
