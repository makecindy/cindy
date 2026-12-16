import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';

const unavailable = () => new Error('DESKTOP_HOST_MUTE_UNAVAILABLE');
export class WindowsMuteHelperMissing extends Error {
  constructor() {
    super('DESKTOP_HOST_MUTE_UNAVAILABLE');
  }
}

const TIMEOUT_MS = 3000;
type Launch = (
  binary: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

function start(child: ChildProcessWithoutNullStreams, probe: boolean) {
  let requested = false;
  let probed = false;
  let stopping = false;
  const closed = new Promise<boolean>((resolve) => {
    child.once('close', (code) => resolve(code === 0));
  });

  function stop() {
    if (!stopping) {
      stopping = true;
      child.stdin.end();
    }
    return closed;
  }

  const ready = new Promise<void>((resolve, reject) => {
    const fail = (error?: NodeJS.ErrnoException) => {
      const missing = error?.code === 'ENOENT' || error instanceof WindowsMuteHelperMissing;
      reject(!requested && missing ? new WindowsMuteHelperMissing() : unavailable());
      void stop();
    };
    const timer = setTimeout(() => {
      fail();
      if (!requested) child.kill();
    }, TIMEOUT_MS);
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.resume();
    child.once('close', (code) => {
      clearTimeout(timer);
      if (probed && code === 0) resolve();
      else reject(unavailable());
    });
    let line = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopping) return;
      line += chunk.toString('utf8');
      if (line.length > 32) return fail();
      if (!line.includes('\n')) return;
      if (!requested) {
        if (/^(ready|host-mute-v1)\r?\n$/.test(line)) return fail(new WindowsMuteHelperMissing());
        if (!/^host-mute-v2\r?\n$/.test(line)) return fail();
        if (probe) {
          probed = true;
          void stop();
          return;
        }
        requested = true;
        line = '';
        child.stdin.write('M');
        return;
      }
      if (!/^muted\r?\n$/.test(line)) return fail();
      clearTimeout(timer);
      resolve();
    });
  });
  return { ready, stop, closed };
}

async function waitForRestore(closed: Promise<boolean>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const success = await Promise.race([
      closed,
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), TIMEOUT_MS);
      }),
    ]);
    if (!success) throw unavailable();
  } finally {
    clearTimeout(timeout);
  }
}

export class WindowsHostMute {
  private probing?: Promise<boolean>;
  private active?: ReturnType<typeof start>;
  private restoring?: Promise<boolean>;
  private revision = 0;

  constructor(
    private readonly binaryPath: () => string | null,
    private readonly launch: Launch = spawn,
  ) {}

  private open(probe: boolean) {
    const binary = this.binaryPath();
    if (!binary) throw unavailable();
    const child = this.launch(binary, ['--host-mute'], { detached: true, windowsHide: true });
    return start(child, probe);
  }

  async available(): Promise<boolean> {
    try {
      if (this.probing) return this.probing;
      const session = this.open(true);
      this.probing = session.ready.then(() => true, () => false);
      void session.closed.then(() => {
        this.probing = undefined;
      });
      return this.probing;
    } catch {
      return false;
    }
  }

  async set(enabled: boolean): Promise<void> {
    if (!enabled) {
      this.revision++;
      if (this.active) {
        const closing = this.active.stop();
        this.active = undefined;
        this.restoring = closing;
        void closing.then(() => {
          if (this.restoring === closing) this.restoring = undefined;
        });
      }
      if (this.restoring) await waitForRestore(this.restoring);
      return;
    }

    const revision = this.revision;
    if (this.restoring) await waitForRestore(this.restoring);
    if (revision !== this.revision) throw unavailable();
    if (!this.active) {
      const session = this.open(false);
      this.active = session;
      void session.closed.then(() => {
        if (this.active === session) this.active = undefined;
      });
    }
    return this.active.ready;
  }
}
