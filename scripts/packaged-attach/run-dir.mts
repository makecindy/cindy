import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EXIT = { ok: 0, crash: 1, usage: 2, artifact: 3, environment: 4, assertion: 5, deadline: 6, cleanup: 7 } as const;
export type ExitKind = Exclude<keyof typeof EXIT, 'ok'>;

export class DriverError extends Error {
  readonly kind: ExitKind;
  constructor(kind: ExitKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export const fail = (kind: ExitKind, message: string): never => {
  throw new DriverError(kind, message);
};

export function failureKind(error: unknown): ExitKind {
  if (error instanceof DriverError) return error.kind;
  return error instanceof Error && error.name === 'AssertionError' ? 'assertion' : 'crash';
}

export function exitCodeOf(error: unknown) {
  return EXIT[failureKind(error)];
}

export const settleExit = (primary: number, cleanup: number) => (primary === EXIT.ok ? cleanup : primary);

export function assertRunAllowed(env: NodeJS.ProcessEnv) {
  if (env.CINDY_TEST_ALLOW_GUI !== '1' || env.CI !== 'true' || env.CINDY_TEST_HEADLESS_ONLY === '1') {
    fail('environment', 'Packaged runs need CI=true and CINDY_TEST_ALLOW_GUI=1; this session only allows headless checks');
  }
}

export async function claimRunDir(dir: string | undefined) {
  if (!dir || !path.isAbsolute(dir)) return fail('usage', '--run-dir must be an absolute path');
  try {
    await mkdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    fail('usage', code === 'EEXIST' ? `--run-dir already exists: ${dir}` : `--run-dir cannot be created (${code})`);
  }
  return dir;
}

export async function writeJsonAtomic(file: string, value: unknown) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, file);
}

export const readJsonFile = async <T,>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));

export async function appendTimeline(dir: string, entry: Record<string, unknown>) {
  await appendFile(path.join(dir, 'timeline.ndjson'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

export async function until<T>(label: string, deadline: number, read: () => Promise<T | undefined> | T | undefined, interval = 50): Promise<T> {
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return fail('deadline', `Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}
