import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';

export class WindowsMuteError extends Error {
  constructor() {
    super('DESKTOP_HOST_MUTE_UNAVAILABLE');
  }
}

const reportedFallbackErrors = new WeakSet<Error>();

export function markWindowsFallbackFailure(error: Error): void {
  reportedFallbackErrors.add(error);
}

export function hasWindowsMuteDiagnostic(error: unknown): boolean {
  return error instanceof WindowsMuteError || (error instanceof Error && reportedFallbackErrors.has(error));
}

const unavailable = () => new WindowsMuteError();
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
  stage: 'launch' | 'handshake' | 'apply' | 'active' | 'restore'
    | 'fallback_load' | 'fallback_apply' | 'fallback_restore',
  code: 'NOT_FOUND' | 'ACCESS_DENIED' | 'START_FAILED' | 'PIPE_ERROR' | 'TIMEOUT'
    | 'INCOMPATIBLE' | 'INVALID_REPLY' | 'NATIVE_FAILURE' | 'UNEXPECTED_EXIT'
    | 'DLOPEN_FAILED' | 'LOAD_FAILED' | 'AUDIO_UNAVAILABLE',
) => void;

export function throttleWindowsMuteFailures(report: WindowsMuteFailure): WindowsMuteFailure {
  const previous = new Map<string, number>();
  return (stage, code) => {
    const key = stage + ':' + code;
    const now = Date.now();
    const last = previous.get(key);
    if (last !== undefined && now >= last && now - last < 60_000) return;
    previous.set(key, now);
    report(stage, code);
  };
}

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
    if (probe || reported || (stopping && !requested)) return;
    reported = true;
    report?.(stage, code);
  };
  const stage = () => {
    if (stopping && requested) return 'restore';
    if (muted) return 'active';
    return requested ? 'apply' : 'handshake';
  };
  const closed = new Promise<boolean>((resolve) => {
    child.once('close', (code) => resolve(code === 0 && (stopping || !requested)));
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
      if (!stopping || muted) record(phase, code);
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
  return {
    ready, stop, closed, record,
    get requested() { return requested; },
    get stopping() { return stopping; },
  };
}

async function waitForRestore(session: ReturnType<typeof start>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      session.closed,
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => {
          session.record('restore', 'TIMEOUT');
          resolve(false);
        }, TIMEOUT_MS);
      }),
    ]);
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
    private readonly report?: WindowsMuteFailure,
  ) {}

  get muteState(): 'idle' | 'requested' | 'unconfirmed' {
    if (this.restoring || (this.active?.requested && this.active.stopping)) return 'unconfirmed';
    return this.active?.requested ? 'requested' : 'idle';
  }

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
        void closing.stop();
        const result = waitForRestore(closing);
        this.restoring = result;
        void closing.closed.then(success => {
          if (this.restoring === result && (success || !closing.requested)) this.restoring = undefined;
        });
      }
      if (this.restoring && !(await this.restoring)) throw unavailable();
      return;
    }

    const revision = this.revision;
    if (this.restoring && !(await this.restoring)) throw unavailable();
    if (revision !== this.revision || this.active?.stopping) throw unavailable();
    if (!this.active) {
      const session = this.open(false);
      this.active = session;
      void session.closed.then(success => {
        if (this.active !== session) return;
        this.active = undefined;
        if (session.requested && !success) this.restoring = Promise.resolve(false);
      });
    }
    return this.active.ready;
  }
}
