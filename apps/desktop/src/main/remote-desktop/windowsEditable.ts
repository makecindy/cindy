import { execFile, type ExecFileException } from 'node:child_process';
import type { DesktopInput } from '@cindy/device-link';

const MAX_AGE_MS = 2000;

export type WindowsEditableFailure = (
  stage: 'launch' | 'query' | 'reply',
  code: 'NOT_FOUND' | 'ACCESS_DENIED' | 'START_FAILED' | 'TIMEOUT'
    | 'UNEXPECTED_EXIT' | 'NATIVE_FAILURE' | 'INVALID_REPLY',
) => void;

function queryFailure(error: unknown): Parameters<WindowsEditableFailure> | undefined {
  const failure: ExecFileException | undefined = error instanceof Error ? error : undefined;
  const code = failure?.code;
  if (failure?.name === 'AbortError' || code === 'ABORT_ERR') return;
  if (code === 'ENOENT') return ['launch', 'NOT_FOUND'];
  if (code === 'EACCES' || code === 'EPERM') return ['launch', 'ACCESS_DENIED'];
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return ['reply', 'INVALID_REPLY'];
  if (failure?.killed || code === 'ETIMEDOUT') return ['query', 'TIMEOUT'];
  if (typeof failure?.syscall === 'string' && failure.syscall.startsWith('spawn')) return ['launch', 'START_FAILED'];
  if (typeof code === 'number' || failure?.signal) return ['query', 'UNEXPECTED_EXIT'];
  return ['query', 'NATIVE_FAILURE'];
}

function run(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { windowsHide: true, timeout: 1200, maxBuffer: 64 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      });
    child.stdin?.end();
  });
}

type Press = { displayId: string; x: number; y: number; time: number; eligible: () => boolean };
type Click = Press & { normalizedX: number; normalizedY: number };

export class WindowsEditableClick {
  private checking?: Promise<boolean>;
  private resolving = false;
  private binary?: string;
  private press?: Press;
  private click?: Click;
  private pending = false;
  private readonly reported = new Map<string, number>();

  constructor(
    private readonly resolve: () => Promise<string | null>,
    private readonly invoke = run,
    private readonly now = () => performance.now(),
    private readonly report?: WindowsEditableFailure,
  ) {}

  readonly editableAvailable = (): Promise<boolean> => {
    this.checking ??= this.check().finally(() => { this.checking = undefined; });
    return this.checking;
  };

  private async locate(): Promise<string | null> {
    if (this.resolving) return null;
    this.resolving = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const lookup = Promise.resolve().then(this.resolve).finally(() => { this.resolving = false; });
      return await Promise.race([
        lookup,
        new Promise<null>((done) => { timer = setTimeout(() => done(null), 1200); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async check(): Promise<boolean> {
    try {
      const binary = await this.locate();
      if (binary && (await this.invoke(binary, ['--editable-check'])) === 'editable-v1') {
        if (binary !== this.binary) this.reset();
        this.binary = binary;
        return true;
      }
    } catch {
    }
    this.binary = undefined;
    this.reset();
    return false;
  }

  supports(binary: string): boolean {
    return this.binary === binary;
  }

  reset(): void {
    this.press = undefined;
    this.click = undefined;
  }

  record(
    displayId: string,
    events: DesktopInput[],
    mapped: DesktopInput[],
    eligible: () => boolean = () => true,
  ): void {
    if (!this.binary || !events.length) return;
    this.click = undefined;
    const time = this.now();
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const point = mapped[i];
      const press = this.press;
      this.press = undefined;
      if (event.kind !== 'button' || event.button !== 0 || point?.kind !== 'button' ||
          !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) continue;
      const { x, y } = point;
      if (event.down) {
        this.press = { displayId, x, y, time, eligible };
      } else if (i === events.length - 1 && press?.displayId === displayId &&
          press.x === x && press.y === y && time - press.time <= MAX_AGE_MS) {
        this.click = {
          displayId, x, y, time, normalizedX: event.x, normalizedY: event.y,
          eligible: () => press.eligible() && eligible(),
        };
      }
    }
  }

  private diagnose(click: Click, failure: Parameters<WindowsEditableFailure>): void {
    if (!this.report || this.click !== click) return;
    const now = this.now();
    if (now - click.time > MAX_AGE_MS) return;
    const key = failure.join(':');
    const previous = this.reported.get(key);
    if (previous !== undefined && now - previous < 60_000) return;
    this.reported.set(key, now);
    try {
      void Promise.resolve(this.report(...failure)).catch(() => undefined);
    } catch {
    }
  }

  readonly editableAt = async (displayId: string, x: number, y: number): Promise<boolean> => {
    const click = this.click;
    if (!click || !click.eligible() || this.pending || !this.binary || click.displayId !== displayId ||
        click.normalizedX !== x || click.normalizedY !== y || this.now() - click.time > MAX_AGE_MS) {
      this.click = undefined;
      return false;
    }
    this.pending = true;
    try {
      const result = await this.invoke(this.binary, ['--editable-at', String(click.x), String(click.y)]);
      if (result !== 'editable' && result !== 'other') this.diagnose(click, ['reply', 'INVALID_REPLY']);
      return result === 'editable' && this.click === click && this.now() - click.time <= MAX_AGE_MS;
    } catch (error) {
      const failure = queryFailure(error);
      if (failure) this.diagnose(click, failure);
      return false;
    } finally {
      if (this.click === click) this.click = undefined;
      this.pending = false;
    }
  };
}
