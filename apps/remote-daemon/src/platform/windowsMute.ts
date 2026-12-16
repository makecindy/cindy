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

export type WindowsMuteFailure = (
  stage: 'launch' | 'handshake' | 'apply' | 'active' | 'restore',
  code: 'NOT_FOUND' | 'ACCESS_DENIED' | 'START_FAILED' | 'PIPE_ERROR' | 'TIMEOUT'
    | 'INCOMPATIBLE' | 'INVALID_REPLY' | 'NATIVE_FAILURE' | 'UNEXPECTED_EXIT',
) => void;

function launchCode(error: unknown) {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (code === 'ENOENT') return 'NOT_FOUND';
  if (code === 'EACCES' || code === 'EPERM') return 'ACCESS_DENIED';
  return 'START_FAILED';
}

function start(child: ChildProcessWithoutNullStreams, probe: boolean, report?: WindowsMuteFailure) {
  let requested = false;
  let probed = false;
  let stopping = false;
  let muted = false;
  let reported = false;
  const record: WindowsMuteFailure = (stage, code) => {
    if (probe || reported || (stopping && !muted)) return;
    reported = true;
    report?.(stage, code);
  };
  const stage = () => muted ? (stopping ? 'restore' : 'active') : requested ? 'apply' : 'handshake';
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
    const fail: WindowsMuteFailure = (phase, code) => {
      record(phase, code);
      const missing = code === 'NOT_FOUND' || code === 'INCOMPATIBLE';
      reject(!requested && missing ? new WindowsMuteHelperMissing() : unavailable());
      void stop();
    };
    const timer = setTimeout(() => {
      fail(stage(), 'TIMEOUT');
      if (!requested) child.kill();
    }, TIMEOUT_MS);
    child.once('error', (error) => fail('launch', launchCode(error)));
    const pipeError = () => fail(stage(), 'PIPE_ERROR');
    child.stdin.on('error', pipeError);
    child.stdout.on('error', pipeError);
    child.stderr.on('error', pipeError);
    child.stderr.resume();
    child.once('close', (code) => {
      clearTimeout(timer);
      if (!stopping || code !== 0) {
        record(stage(), code === 2 ? 'NATIVE_FAILURE' : 'UNEXPECTED_EXIT');
      }
      if (probed && code === 0) resolve();
      else reject(unavailable());
    });
    let line = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopping) return;
      line += chunk.toString('utf8');
      if (line.length > 32) return fail(stage(), 'INVALID_REPLY');
      if (!line.includes('\n')) return;
      if (!requested) {
        if (/^(ready|host-mute-v1)\r?\n$/.test(line)) return fail('handshake', 'INCOMPATIBLE');
        if (!/^host-mute-v2\r?\n$/.test(line)) return fail('handshake', 'INVALID_REPLY');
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
      if (muted || !/^muted\r?\n$/.test(line)) return fail(stage(), 'INVALID_REPLY');
      muted = true;
      clearTimeout(timer);
      resolve();
    });
  });
  return { ready, stop, closed, record };
}

async function waitForRestore(session: ReturnType<typeof start>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const success = await Promise.race([
      session.closed,
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => {
          session.record('restore', 'TIMEOUT');
          resolve(false);
        }, TIMEOUT_MS);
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
  private restoring?: ReturnType<typeof start>;
  private revision = 0;

  constructor(
    private readonly binaryPath: () => string | null,
    private readonly launch: Launch = spawn,
    private readonly report?: WindowsMuteFailure,
  ) {}

  private open(probe: boolean) {
    let child: ChildProcessWithoutNullStreams;
    try {
      const binary = this.binaryPath();
      if (!binary) throw new WindowsMuteHelperMissing();
      child = this.launch(binary, ['--host-mute'], { detached: true, windowsHide: true });
    } catch (error) {
      const code = error instanceof WindowsMuteHelperMissing ? 'NOT_FOUND' : launchCode(error);
      if (!probe) this.report?.('launch', code);
      throw code === 'NOT_FOUND' ? new WindowsMuteHelperMissing() : unavailable();
    }
    return start(child, probe, this.report);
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
        const closing = this.active;
        this.active = undefined;
        this.restoring = closing;
        void closing.stop().then(() => {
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
