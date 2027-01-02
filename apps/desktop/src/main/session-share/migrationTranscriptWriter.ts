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

export class TranscriptLines extends Transform {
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
  source: Readable | (() => Readable),
  target: string,
  rewrite: TranscriptRewrite | null,
  assertStillValid?: () => void,
  options?: { pinned: boolean },
): Promise<void> {
  const eagerSource = typeof source === 'function' ? undefined : source;
  let pipelineStarted = false;
  try {
    const guardDirectory = options?.pinned || !!assertStillValid;
    assertStillValid?.();
    const fs = process.getBuiltinModule('fs');
    const dir = path.resolve(path.dirname(target));
    const isPinnedFd = (name: string) => process.platform === 'linux' && /^\/proc\/self\/fd\/\d+$/.test(name);
    const isInsidePinnedRoot = (name: string) =>
      (process.platform === 'linux' && /^\/proc\/self\/fd\/\d+\/.+/.test(name))
      || (process.platform === 'darwin' && /^\/\.vol\/\d+\/\d+\/.+/.test(name));
    const named = (name: string) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    const namedDir = (name: string) => isPinnedFd(name)
      ? fs.statSync(name, { bigint: true, throwIfNoEntry: false })
      : fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    const matches = (name: string, expected: BigIntStats) => {
      const current = named(name);
      return expected.ino !== 0n && current?.dev === expected.dev && current.ino === expected.ino;
    };
    const matchesDir = (name: string, expected: BigIntStats) => {
      const current = namedDir(name);
      return expected.ino !== 0n && current?.dev === expected.dev && current.ino === expected.ino;
    };
    let ancestor = dir;
    let original = guardDirectory ? namedDir(dir) : undefined;
    while (guardDirectory && !original && path.dirname(ancestor) !== ancestor) {
      ancestor = path.dirname(ancestor);
      original = namedDir(ancestor);
    }
    const allowSymlinkAncestor =
      !options?.pinned && ancestor !== dir && !isInsidePinnedRoot(ancestor) && Boolean(original?.isSymbolicLink());
    const originalTarget = allowSymlinkAncestor
      ? fs.statSync(ancestor, { bigint: true, throwIfNoEntry: false })
      : undefined;
    if (original && (allowSymlinkAncestor ? !originalTarget?.isDirectory() : !original.isDirectory())) {
      throw Error('Transcript directory changed');
    }
    if (isPinnedFd(dir)) {
      if (!namedDir(dir)?.isDirectory()) throw Error('Transcript directory changed');
    } else {
      await fsp.mkdir(dir, { recursive: true });
    }
    assertStillValid?.();
    if (original && !matchesDir(ancestor, original)) throw Error('Transcript directory changed');
    if (originalTarget) {
      const currentTarget = fs.statSync(ancestor, { bigint: true, throwIfNoEntry: false });
      if (
        originalTarget.ino === 0n
        || currentTarget?.dev !== originalTarget.dev
        || currentTarget.ino !== originalTarget.ino
        || !currentTarget.isDirectory()
      ) {
        throw Error('Transcript directory changed');
      }
    }
    const parent = guardDirectory ? namedDir(dir) : undefined;
    if (guardDirectory && !parent?.isDirectory()) throw Error('Transcript directory changed');
    const check = () => {
      assertStillValid?.();
      if (parent && !matchesDir(dir, parent)) throw Error('Transcript directory changed');
    };
    const pinned = parent && process.platform === 'darwin' ? `/.vol/${parent.dev}/${parent.ino}` : dir;
    const anchor = parent && process.platform === 'linux'
      ? fs.openSync(dir, constants.O_DIRECTORY | (isPinnedFd(dir) ? 0 : constants.O_NOFOLLOW))
      : undefined;
    const base = anchor === undefined ? pinned : `/proc/self/fd/${anchor}`;
    const temp = path.join(base, `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
    target = path.join(base, path.basename(target));
    let staged: BigIntStats | undefined;
    try {
      if (parent) {
        const fixed = fs.statSync(base, { bigint: true });
        if (fixed.dev !== parent.dev || fixed.ino !== parent.ino) throw Error('Transcript directory changed');
      }
      const steps: Transform[] = rewrite ? [new TranscriptLines(rewrite)] : [];
      check();
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        staged = fs.fstatSync(fd, { bigint: true });
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
      const output = createWriteStream(temp, { fd });
      if (parent) steps.push(new Transform({
        transform(chunk, _encoding, done) {
          try {
            check();
            if (!matches(temp, staged!)) throw Error('Transcript changed');
          } catch (error) { done(error as Error); return; }
          done(null, chunk);
        },
      }));
      let input: Readable;
      try {
        input = typeof source === 'function' ? source() : source;
      } catch (error) {
        output.destroy();
        throw error;
      }
      pipelineStarted = true;
      await pipeline(input, ...steps, output);
      const backup = temp + '.previous';
      let preserved: BigIntStats | undefined;
      try {
        if (parent) {
          check();
          if (await preserveTranscript(target, backup)) preserved = named(backup);
        }
        const publish = () => {
          check();
          if (!matches(temp, staged!)) throw Error('Transcript changed');
          return fsp.rename(temp, target);
        };
        try {
          await publish();
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EPERM' && code !== 'EEXIST') throw error;
          await publish();
        }
        try {
          check();
        } catch (error) {
          const previous = preserved;
          preserved = undefined;
          if (matches(target, staged)) {
            if (previous && matches(backup, previous)) await restoreTranscript(backup, target, staged);
            else if (!previous) await fsp.unlink(target);
          }
          throw error;
        }
      } finally {
        if (preserved && matches(backup, preserved)) fs.unlinkSync(backup);
      }
    } finally {
      try {
        if (staged && matches(temp, staged)) fs.unlinkSync(temp);
      } finally {
        if (anchor !== undefined) fs.closeSync(anchor);
      }
    }
  } catch (error) {
    if (!pipelineStarted && eagerSource && !eagerSource.destroyed) {
      eagerSource.destroy();
    }
    throw error;
  }
}
