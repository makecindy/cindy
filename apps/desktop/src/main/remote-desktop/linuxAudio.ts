import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

const executable = '/usr/bin/pw-record';
const bytesPerFrame = 8;
const maxBytes = 4800 * bytesPerFrame;

let rawFlag: string[] | undefined;
const readHelp = () =>
  new Promise<string>((resolve, reject) => {
    execFile(executable, ['--help'], { encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
export async function probeRawOutputArgs(help: () => Promise<string> = readHelp): Promise<string[]> {
  if (rawFlag) return rawFlag;
  try {
    rawFlag = /(^|\s)--raw\b/m.test(await help()) ? ['--raw'] : [];
  } catch {
    rawFlag = ['--raw'];
  }
  return rawFlag;
}

export function rawOutputArgs(): string[] {
  return rawFlag ?? ['--raw'];
}

export function resetRawOutputArgsForTesting(): void {
  rawFlag = undefined;
}

export function supportsLinuxAudio(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    accessSync(executable, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class LinuxDesktopAudio {
  private child: ChildProcessWithoutNullStreams | null = null;
  private samples: Buffer = Buffer.alloc(0);
  private failed = false;
  private lastRead = 0;
  private lastData = 0;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  constructor(
    private readonly launch = () =>
      spawn(
        executable,
        [
          ...rawOutputArgs(),
          '--format',
          'f32',
          '--rate',
          '48000',
          '--channels',
          '2',
          '--latency',
          '20ms',
          '--properties',
          '{ stream.capture.sink=true node.name=cindy-desktop-audio media.role=Screen }',
          '-',
        ],
        { stdio: 'pipe' },
      ),
  ) {}

  start(): void {
    this.stop();
    this.failed = false;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.launch();
    } catch {
      this.failed = true;
      return;
    }
    this.child = child;
    this.lastRead = Date.now();
    this.lastData = this.lastRead;
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      if (chunk.length) this.lastData = Date.now();
      const joined = Buffer.concat([this.samples, chunk]);
      const discard = Math.max(
        0,
        Math.ceil((joined.length - maxBytes) / bytesPerFrame) * bytesPerFrame,
      );
      this.samples = Buffer.from(joined.subarray(discard));
    });
    const failed = () => {
      if (this.child !== child) return;
      this.stop();
      this.failed = true;
    };
    child.once('error', failed);
    child.once('exit', failed);
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastRead > 3000 || Date.now() - this.lastData > 5000) failed();
    }, 1000);
    this.watchdog.unref();
  }

  read(): Uint8Array {
    if (!this.child || this.failed) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
    this.lastRead = Date.now();
    const size = this.samples.length - (this.samples.length % bytesPerFrame);
    const result = Uint8Array.from(this.samples.subarray(0, size));
    this.samples = Buffer.from(this.samples.subarray(size));
    return result;
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.samples = Buffer.alloc(0);
    clearInterval(this.watchdog);
    this.watchdog = undefined;
    if (child) {
      child.stdin.destroy();
      child.kill('SIGKILL');
    }
  }
}
