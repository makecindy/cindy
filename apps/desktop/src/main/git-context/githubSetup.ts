import { execFile, spawn } from 'node:child_process';
import {
  normalizeGithubOrganization,
  type GithubSetupMode,
  type GithubSetupStartOptions,
  type GithubSetupState,
} from '../../shared/githubSetup.js';
import { resolveGhBinary } from './ghBinary.js';
import { checkGhAccount, ghAccountEnv } from './ghCliTokenSource.js';

export interface GithubLoginOptions {
  mode?: GithubSetupMode;
  organization?: string;
}

export interface GithubSetupInternalStartOptions extends GithubSetupStartOptions {
  /** When false (background auto-start from connect_account), skip downloading/installing gh. */
  allowInstall?: boolean;
}

export type GithubDeviceFlowResult =
  | { status: 'challenge'; userCode: string }
  | { status: 'busy' | 'cancelled' | 'connected' | 'failed' | 'missing-cli' | 'timeout' | 'unavailable' };

interface SetupDeps {
  resolveBinary(): Promise<string>;
  available(binary: string, signal: AbortSignal): Promise<boolean>;
  authenticated(binary: string, signal: AbortSignal): Promise<boolean>;
  install(signal: AbortSignal, update: (state: GithubSetupState) => void, beforeDispatch?: () => void): Promise<string>;
  login(
    binary: string,
    signal: AbortSignal,
    update: (state: GithubSetupState) => void,
    options?: GithubLoginOptions,
  ): Promise<void>;
  connected(): void;
}

const isChallengeReadyOrTerminal = (state: GithubSetupState): boolean =>
  Boolean(state.userCode)
  || state.phase === 'idle'
  || state.phase === 'connected'
  || state.phase === 'error'
  || state.phase === 'cancelled';

/** One host-owned operation shared by all local windows. Closing a dialog does
 * not lose the device code or stop an installation. Cancellation waits for the
 * child to exit before another operation may start. */
export class GithubSetup {
  private state: GithubSetupState = { phase: 'idle' };
  private controller?: AbortController;
  private operation?: Promise<void>;
  private readonly listeners = new Set<(state: GithubSetupState) => void>();
  constructor(private readonly deps: SetupDeps) {}
  snapshot(): GithubSetupState {
    if (this.controller?.signal.aborted) return { phase: 'cancelled' };
    return { ...this.state };
  }
  private setState(next: GithubSetupState): void {
    this.state = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(this.snapshot());
      } catch {
        /* listener errors never break setup state transitions */
      }
    }
  }
  start(options?: GithubSetupInternalStartOptions, signal?: AbortSignal, beforeDispatch?: () => void): GithubSetupState {
    this.begin(options, signal, beforeDispatch);
    return this.snapshot();
  }
  private begin(
    options?: GithubSetupInternalStartOptions, signal?: AbortSignal, beforeDispatch?: () => void,
  ): AbortController | undefined {
    if (this.controller || signal?.aborted) return undefined;
    const mode: GithubSetupMode = options?.mode === 'refresh' ? 'refresh' : 'login';
    const organization = normalizeGithubOrganization(options?.organization);
    const allowInstall = options?.allowInstall !== false;
    const meta: Pick<GithubSetupState, 'mode' | 'organization'> = {
      ...(mode === 'refresh' ? { mode } : {}),
      ...(organization ? { organization } : {}),
    };
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    this.controller = controller;
    this.setState({ phase: 'checking', ...meta });
    this.operation = this.run(controller, { mode, organization, allowInstall, meta }, beforeDispatch).finally(() => {
      signal?.removeEventListener('abort', abort);
    });
    return controller;
  }
  async startDeviceFlow(options?: GithubSetupStartOptions, signal?: AbortSignal): Promise<GithubDeviceFlowResult> {
    if (signal?.aborted) return { status: 'cancelled' };
    const controller = this.begin({ ...options, allowInstall: false }, signal);
    if (!controller) return { status: 'busy' };
    const state = await this.waitForChallenge(controller);
    if (state.error === 'timeout') return { status: 'timeout' };
    if (controller.signal.aborted || state.phase === 'cancelled') return { status: 'cancelled' };
    if (state.phase === 'authorizing' && state.userCode) return { status: 'challenge', userCode: state.userCode };
    if (state.phase === 'connected') return { status: 'connected' };
    if (state.phase === 'idle') return { status: 'missing-cli' };
    return { status: 'failed' };
  }
  private waitForChallenge(controller: AbortController): Promise<GithubSetupState> {
    if (controller.signal.aborted) return Promise.resolve({ phase: 'cancelled' });
    if (isChallengeReadyOrTerminal(this.state)) {
      return Promise.resolve(this.snapshot());
    }
    return new Promise<GithubSetupState>((resolve) => {
      let settled = false;
      const done = (state: GithubSetupState) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.listeners.delete(onState);
        controller.signal.removeEventListener('abort', onAbort);
        resolve(state);
      };
      const onState = (next: GithubSetupState) => {
        if (isChallengeReadyOrTerminal(next)) done(next);
      };
      const onAbort = () => done({ phase: 'cancelled' });
      const timer = setTimeout(() => {
        done({ phase: 'error', error: 'timeout' });
        controller.abort();
      }, 12_000);
      timer.unref?.();
      this.listeners.add(onState);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  async cancel(): Promise<GithubSetupState> {
    this.controller?.abort();
    await this.operation;
    return this.snapshot();
  }
  private async run(
    controller: AbortController,
    opts: {
      mode: GithubSetupMode;
      organization?: string;
      allowInstall: boolean;
      meta: Pick<GithubSetupState, 'mode' | 'organization'>;
    },
    beforeDispatch?: () => void,
  ): Promise<void> {
    const { signal } = controller;
    const { mode, organization, allowInstall, meta } = opts;
    let stage: 'install' | 'login' = 'install';
    const finish = (next: GithubSetupState) => {
      if (this.controller === controller) this.controller = undefined;
      this.setState(next);
    };
    const update = (state: GithubSetupState) => {
      if (!signal.aborted) this.setState({ ...meta, ...state });
    };
    try {
      let binary = await this.deps.resolveBinary();
      signal.throwIfAborted();
      if (!(await this.deps.available(binary, signal))) {
        signal.throwIfAborted();
        if (!allowInstall) {
          finish({ phase: 'idle' });
          return;
        }
        beforeDispatch?.();
        binary = await this.deps.install(signal, update, beforeDispatch);
      }
      signal.throwIfAborted();
      stage = 'login';
      this.setState({ phase: 'checking', ...meta });
      const alreadyAuthenticated = await this.deps.authenticated(binary, signal);
      if (mode === 'refresh' || !alreadyAuthenticated) {
        signal.throwIfAborted();
        this.setState({ phase: 'authorizing', ...meta });
        const loginMode: GithubSetupMode = mode === 'refresh' && alreadyAuthenticated ? 'refresh' : 'login';
        // loginWithGh spawns synchronously. Recheck after looking up the active gh account.
        beforeDispatch?.();
        await this.deps.login(
          binary,
          signal,
          update,
          loginMode === 'refresh' || organization
            ? { mode: loginMode, ...(organization ? { organization } : {}) }
            : undefined,
        );
        signal.throwIfAborted();
        this.setState({ phase: 'checking', ...meta });
        if (!(await this.deps.authenticated(binary, signal))) throw new Error('login');
      }
      signal.throwIfAborted();
      beforeDispatch?.();
      this.deps.connected();
      finish({ phase: 'connected', ...meta });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      finish(
        signal.aborted
          ? { phase: 'cancelled', ...meta }
          : {
              phase: 'error',
              error: code === 'unsupported' || code === 'timeout' || code === 'network' ? code : stage,
              ...meta,
            },
      );
    }
  }
}

export function checkGhBinary(binary: string, expected?: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ['--version'],
      { timeout: 15_000, windowsHide: true, env: ghAccountEnv(), ...(signal ? { signal } : {}) },
      (err, stdout) => {
        resolve(!err && (!expected || stdout.startsWith(`gh version ${expected} `)));
      },
    );
  });
}

/** Parse only the documented device-code line. Never forward raw CLI output. */
export function deviceCodeFromOutput(output: string): string | undefined {
  return /(?:one-time code:\s*|One-time code \()([A-Z0-9]{4}-[A-Z0-9]{4})(?=[\s)]|$)/.exec(
    output,
  )?.[1];
}

export function loginWithGh(
  binary: string,
  signal: AbortSignal,
  update: (state: GithubSetupState) => void,
  options?: GithubLoginOptions,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Pipes make gh noninteractive: it prints the code and URL and polls GitHub,
    // without opening a browser or prompting for Enter/SSH/git configuration.
    // Refresh keeps existing scopes and git protocol (SSH/HTTPS) intact while issuing a
    // new OAuth token authorized for SAML SSO organizations.
    const args =
      options?.mode === 'refresh'
        ? ['auth', 'refresh', '--hostname', 'github.com']
        : [
            'auth',
            'login',
            '--hostname',
            'github.com',
            '--web',
            '--git-protocol',
            'https',
            '--scopes',
            'workflow,project,notifications,read:packages,write:packages',
          ];
    const child = spawn(
      binary,
      args,
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1' },
      },
    );
    let output = '';
    let timedOut = false;
    const read = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-8192);
      const userCode = deviceCodeFromOutput(output);
      if (userCode)
        update({
          phase: 'authorizing',
          userCode,
          verificationUrl: 'https://github.com/login/device',
        });
    };
    child.stderr.on('data', read);
    // Drain stdout too, but do not store or expose it (may contain sensitive data).
    child.stdout.resume();
    const stop = () => {
      child.kill();
    };
    signal.addEventListener('abort', stop, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, 15 * 60_000);
    const clean = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      output = '';
    };
    child.once('error', () => {
      clean();
      reject(new Error('login'));
    });
    child.once('close', (code) => {
      clean();
      if (signal.aborted || timedOut || code !== 0)
        reject(new Error(timedOut ? 'timeout' : 'login'));
      else resolve();
    });
    if (signal.aborted) stop();
  });
}

export function createGithubSetup(connected: () => void, install?: SetupDeps['install']): GithubSetup {
  return new GithubSetup({
    resolveBinary: resolveGhBinary,
    available: (binary, signal) => checkGhBinary(binary, undefined, signal),
    // Token reads use the active account; stale secondary accounts must not block setup.
    authenticated: (binary, signal) => checkGhAccount(binary, undefined, signal),
    login: loginWithGh,
    connected,
    install: install ?? (async () => { throw new Error('unsupported'); }),
  });
}
