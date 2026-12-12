import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface AsyncJsonSettings<T> {
  read(): Promise<T>;
  update<R>(change: (current: T) => { next: T; result: R }, assertCurrent?: () => void): Promise<R>;
  createIfMissing(value: T, assertCurrent: () => void): Promise<boolean>;
  idle(): Promise<void>;
  reset(assertCurrent?: () => void, validateCurrent?: (value: T) => void): Promise<void>;
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function replaceFile(file: string, contents: string, assertCurrent?: () => void): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, contents, 'utf8');
    for (let attempt = 0; ; attempt++) {
      assertCurrent?.();
      try {
        await fs.rename(temporary, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (process.platform !== 'win32' || !RETRYABLE_RENAME.has(code) || attempt >= 4) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function createFile(file: string, contents: string, assertCurrent: () => void): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, contents, 'utf8');
    assertCurrent();
    await fs.link(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export function createAsyncJsonSettings<T>(options: {
  filePath(): string;
  defaults(): T;
  normalize(raw: unknown): T;
  log: { warn(message: string, meta?: unknown): void };
  label: string;
}): AsyncJsonSettings<T> {
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <R>(task: () => Promise<R>): Promise<R> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const load = async (file: string): Promise<T> => {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.defaults();
      throw error;
    }
    try {
      return options.normalize(JSON.parse(text));
    } catch (error) {
      options.log.warn(`${options.label} is unreadable; using defaults`, { file, error: String(error) });
      return options.defaults();
    }
  };
  return {
    read: () => inOrder(() => load(options.filePath())),
    update: (change, assertCurrent) => inOrder(async () => {
      assertCurrent?.();
      const file = options.filePath();
      const current = await load(file);
      assertCurrent?.();
      const { next, result } = change(current);
      await replaceFile(file, `${JSON.stringify(next, null, 2)}\n`, assertCurrent);
      return result;
    }),
    createIfMissing: (value, assertCurrent) => inOrder(async () => {
      assertCurrent();
      const file = options.filePath();
      try {
        await fs.access(file);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return createFile(file, `${JSON.stringify(value, null, 2)}\n`, assertCurrent);
    }),
    async idle() {
      for (let settled = tail; ; settled = tail) {
        await settled;
        if (settled === tail) return;
      }
    },
    reset: (assertCurrent, validateCurrent) => inOrder(async () => {
      assertCurrent?.();
      const file = options.filePath();
      if (validateCurrent) {
        const current = await load(file);
        assertCurrent?.();
        validateCurrent(current);
      }
      await fs.rm(file, { force: true });
    }),
  };
}
