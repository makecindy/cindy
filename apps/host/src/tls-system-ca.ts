import tls from 'node:tls';
import { Worker } from 'node:worker_threads';

export type HostSystemCaWarmupMode = 'cache-only' | 'collect-system';

export interface HostSystemCaDeps {
  env?: NodeJS.ProcessEnv;
  execArgv?: readonly string[];
  getCACertificates?: (type: 'default' | 'system') => readonly string[];
  setDefaultCACertificates?: (certs: readonly string[]) => void;
  spawnWarmupWorker?: (mode: HostSystemCaWarmupMode) => Promise<readonly string[] | null>;
  onFailure?: (stage: string, error: unknown) => void;
}

export function isHostSystemCaDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_USE_SYSTEM_CA === '0';
}

export function hasProcessSystemCaEnabled(
  execArgv: readonly string[] = process.execArgv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return execArgv.includes('--use-system-ca') || env.NODE_USE_SYSTEM_CA === '1';
}

function defaultOnFailure(stage: string, error: unknown): void {
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : error instanceof Error
      ? error.name
      : 'UnknownError';
  console.warn(`[host] system CA ${stage} failed:`, code);
}

function defaultGetCACertificates(type: 'default' | 'system'): readonly string[] {
  const fn = (tls as unknown as { getCACertificates?: (kind: 'default' | 'system') => readonly string[] }).getCACertificates;
  return typeof fn === 'function' ? fn(type) : [];
}

function defaultSetDefaultCACertificates(certs: readonly string[]): void {
  const fn = (tls as unknown as { setDefaultCACertificates?: (list: readonly string[]) => void }).setDefaultCACertificates;
  if (typeof fn === 'function') fn(certs);
}

function defaultSpawnWarmupWorker(
  mode: HostSystemCaWarmupMode,
  onFailure: (stage: string, error: unknown) => void,
): Promise<readonly string[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: readonly string[] | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const script = mode === 'cache-only'
      ? 'require("node:tls").getCACertificates("system");'
      : 'const tls=require("node:tls");const{parentPort}=require("node:worker_threads");parentPort?.postMessage(tls.getCACertificates("system"));';
    let worker: Worker;
    try {
      worker = new Worker(script, { eval: true, execArgv: [] });
    } catch (error) {
      onFailure('warmup-spawn', error);
      finish(null);
      return;
    }
    worker.unref();
    if (mode === 'collect-system') {
      worker.once('message', (certs: unknown) => {
        finish(Array.isArray(certs) ? certs.filter((item): item is string => typeof item === 'string') : null);
      });
    }
    worker.once('error', (error) => {
      onFailure('warmup-worker', error);
      finish(null);
    });
    worker.once('exit', (code) => {
      if (mode === 'cache-only') {
        if (code !== 0) onFailure('warmup-exit', new Error(`exit:${code}`));
        finish(code === 0 ? [] : null);
      } else {
        finish(null);
      }
    });
  });
}

export function createHostSystemCaRuntime(deps: HostSystemCaDeps = {}) {
  let applied = false;
  let warmupPromise: Promise<boolean> | null = null;

  const currentEnv = () => deps.env ?? process.env;
  const currentExecArgv = () => deps.execArgv ?? process.execArgv;
  const reportFailure = (stage: string, error: unknown) => (deps.onFailure ?? defaultOnFailure)(stage, error);
  const readCerts = (type: 'default' | 'system') =>
    (deps.getCACertificates ?? defaultGetCACertificates)(type);
  const writeDefaultCerts = (certs: readonly string[]) =>
    (deps.setDefaultCACertificates ?? defaultSetDefaultCACertificates)(certs);
  const spawnWorker = (mode: HostSystemCaWarmupMode) =>
    deps.spawnWarmupWorker ? deps.spawnWarmupWorker(mode) : defaultSpawnWarmupWorker(mode, reportFailure);

  const applySystemCertificates = (systemCerts: readonly string[]): boolean => {
    if (applied) return false;
    applied = true;
    if (systemCerts.length === 0) return false;
    try {
      const defaultCerts = readCerts('default');
      const seen = new Set(defaultCerts);
      const merged = [...defaultCerts];
      for (const cert of systemCerts) {
        if (!seen.has(cert)) {
          seen.add(cert);
          merged.push(cert);
        }
      }
      if (merged.length === defaultCerts.length) return false;
      writeDefaultCerts(merged);
      return true;
    } catch (error) {
      reportFailure('apply', error);
      return false;
    }
  };

  const ensureHostSystemCa = (): boolean => {
    const env = currentEnv();
    const execArgv = currentExecArgv();
    if (applied || isHostSystemCaDisabled(env) || hasProcessSystemCaEnabled(execArgv, env)) {
      return false;
    }
    let systemCerts: readonly string[];
    try {
      systemCerts = readCerts('system');
    } catch (error) {
      applied = true;
      reportFailure('read', error);
      return false;
    }
    return applySystemCertificates(systemCerts);
  };

  const warmHostSystemCaInBackground = (): Promise<boolean> => {
    const env = currentEnv();
    const execArgv = currentExecArgv();
    if (isHostSystemCaDisabled(env)) return Promise.resolve(false);
    if (warmupPromise) return warmupPromise;
    const mode: HostSystemCaWarmupMode = hasProcessSystemCaEnabled(execArgv, env)
      ? 'cache-only'
      : 'collect-system';
    warmupPromise = spawnWorker(mode)
      .then((certs) => {
        if (mode === 'cache-only') return certs !== null;
        if (!certs || applied || isHostSystemCaDisabled(currentEnv()) || hasProcessSystemCaEnabled(currentExecArgv(), currentEnv())) {
          return false;
        }
        return applySystemCertificates(certs);
      })
      .catch((error) => {
        reportFailure('warmup', error);
        return false;
      });
    return warmupPromise;
  };

  const resetForTest = (): void => {
    applied = false;
    warmupPromise = null;
  };

  return {
    ensureHostSystemCa,
    warmHostSystemCaInBackground,
    resetForTest,
  };
}

const defaultRuntime = createHostSystemCaRuntime();

export const ensureHostSystemCa = (): boolean => defaultRuntime.ensureHostSystemCa();
export const warmHostSystemCaInBackground = (): Promise<boolean> => defaultRuntime.warmHostSystemCaInBackground();
export const resetHostSystemCaStateForTest = (): void => defaultRuntime.resetForTest();

export function wrapHostOutboundTransport<T extends {
  guardedOutboundFetch: (...args: any[]) => any;
  resolveOutboundDispatcher: (...args: any[]) => any;
  outboundFetch: (...args: any[]) => any;
  outboundUndiciFetch: (...args: any[]) => any;
  admittedOutboundUndiciFetch: (admit: () => void) => (...args: any[]) => any;
  createOutboundHttpAgent: (...args: any[]) => any;
}>(transport: T, ensure: () => unknown = ensureHostSystemCa): T {
  const wrap = <F extends (...args: any[]) => any>(fn: F): F => ((...args: Parameters<F>) => {
    ensure();
    return fn(...args);
  }) as F;
  return {
    ...transport,
    guardedOutboundFetch: wrap(transport.guardedOutboundFetch),
    resolveOutboundDispatcher: wrap(transport.resolveOutboundDispatcher),
    outboundFetch: wrap(transport.outboundFetch),
    outboundUndiciFetch: wrap(transport.outboundUndiciFetch),
    admittedOutboundUndiciFetch: (admit => wrap(transport.admittedOutboundUndiciFetch(admit))) as T['admittedOutboundUndiciFetch'],
    createOutboundHttpAgent: wrap(transport.createOutboundHttpAgent),
  };
}
