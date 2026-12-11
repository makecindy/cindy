import dns from 'node:dns/promises';
import { connect } from 'node:net';

import { session } from 'electron';

export interface EndpointFetchProbes {
  resolveProxy(url: string): Promise<string>;
  lookupHost(hostname: string): Promise<string[]>;
  connectTcp(hostname: string, port: number, timeoutMs: number): Promise<void>;
}

export type ProbeOutcome<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface EndpointFetchProbeReport {
  proxy: ProbeOutcome<{ value: string }>;
  dns: ProbeOutcome<{ addresses: string[] }>;
  tcp: ProbeOutcome<{ elapsedMs: number }>;
}

const PROBE_TIMEOUT_MS = 4_000;

function describe(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return String(code ?? message).replace(/\s+/g, ' ').trim().slice(0, 60) || 'unknown';
}

export function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label}-timeout-${timeoutMs}ms`)),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export function createDefaultProbes(): EndpointFetchProbes {
  return {
    resolveProxy(url) {
      return session.defaultSession.resolveProxy(url);
    },
    async lookupHost(hostname) {
      const records = await dns.lookup(hostname, { all: true });
      return records.map((record) => record.address);
    },
    connectTcp(hostname, port, timeoutMs) {
      return new Promise((resolve, reject) => {
        const socket = connect({ host: hostname, port });
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          socket.destroy();
          if (err) reject(err);
          else resolve();
        };
        socket.setTimeout(timeoutMs, () => finish(new Error('ETIMEDOUT')));
        socket.once('connect', () => finish());
        socket.once('error', (err) => finish(err));
      });
    },
  };
}

export async function probeEndpointFetch(
  url: string,
  probes: EndpointFetchProbes,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<EndpointFetchProbeReport> {
  let hostname = '';
  let port = 443;
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname;
    port = parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443;
  } catch {
    return {
      proxy: { ok: false, error: 'invalid-url' },
      dns: { ok: false, error: 'invalid-url' },
      tcp: { ok: false, error: 'invalid-url' },
    };
  }

  const proxy = withDeadline(probes.resolveProxy(url), timeoutMs, 'proxy')
    .then((value) => ({ ok: true as const, value: value.trim() || 'unknown' }))
    .catch((err: unknown) => ({ ok: false as const, error: describe(err) }));

  const dnsProbe = withDeadline(probes.lookupHost(hostname), timeoutMs, 'dns')
    .then((addresses) => ({ ok: true as const, addresses }))
    .catch((err: unknown) => ({ ok: false as const, error: describe(err) }));

  const startedAt = Date.now();
  const tcp = withDeadline(probes.connectTcp(hostname, port, timeoutMs), timeoutMs, 'tcp')
    .then(() => ({ ok: true as const, elapsedMs: Date.now() - startedAt }))
    .catch((err: unknown) => ({ ok: false as const, error: describe(err) }));

  return {
    proxy: await proxy,
    dns: await dnsProbe,
    tcp: await tcp,
  };
}

export function formatEndpointFetchDiagnosis(report: EndpointFetchProbeReport): string {
  const proxy = report.proxy.ok ? report.proxy.value : `fail(${report.proxy.error})`;
  const dnsPart = report.dns.ok
    ? `ok(${report.dns.addresses.slice(0, 2).join(',') || 'none'})`
    : `fail(${report.dns.error})`;
  const tcpPart = report.tcp.ok ? `ok(${report.tcp.elapsedMs}ms)` : `fail(${report.tcp.error})`;
  return `proxy=${proxy} dns=${dnsPart} tcp=${tcpPart}`;
}
