import net from 'node:net';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startAgentNetRelay } from '@cindy/agent-net-relay';
import { initializeRelay, startRelayServer } from '@cindy/device-link-relay';
import { LinkDirection, startShapedProxy, startUdpProxy, type LinkProfile } from './network.js';

type Meter = { bytes: number; udpBytes: number; dropped: number };
type Request = { id: number } & (
  | { op: 'init'; profile: LinkProfile; direct?: boolean }
  | { op: 'agent-net-relay'; dataDir: string; bootstrap: Parameters<typeof startAgentNetRelay>[0]['bootstrap'] }
  | { op: 'v1-relay'; dataDir: string; init: Omit<Parameters<typeof initializeRelay>[0], 'dataDir'> }
  | { op: 'tcp'; relayPort: number }
  | { op: 'udp'; relayUdpPort: number }
  | { op: 'meters' }
  | { op: 'close' });

const ADMIN_LINE: LinkProfile = { name: 'admin', rateBytesPerSec: 1_000_000_000, oneWayDelayMs: 0, queueLimitBytes: 64 * 1024 * 1024 };

class Network {
  private lines: Record<'hostUp' | 'hostDown' | 'controllerUp' | 'controllerDown', LinkDirection> | null = null;
  private readonly closers: Array<() => Promise<unknown> | unknown> = [];
  private direct = false;
  private readonly push = setInterval(() => { if (this.lines) this.reply({ meters: this.snapshot() }); }, 50);

  constructor(private readonly reply: (message: unknown) => void,
    private readonly remote: { advertise: string; tls?: { cert: string; key: string } } | null) {}

  private snapshot() {
    return Object.fromEntries(Object.entries(this.lines ?? {}).map(([key, line]) =>
      [key, { bytes: line.bytes, udpBytes: line.udpBytes, dropped: line.dropped } satisfies Meter]));
  }

  private get listenHost() { return this.remote ? '0.0.0.0' : '127.0.0.1'; }
  private address(port: number) { return `${this.remote?.advertise ?? '127.0.0.1'}:${port}`; }

  private async dataDir(given: string, name: string): Promise<string> {
    if (!this.remote) return given;
    const prefix = path.join(tmpdir(), 'cindy-agent-net-bench-remote-');
    const directory = await mkdtemp(prefix);
    this.closers.push(async () => {
      if (!path.resolve(directory).startsWith(prefix)) throw new Error('UNSAFE_BENCH_DIRECTORY');
      await rm(directory, { recursive: true, force: true });
    });
    return path.join(directory, name);
  }

  async handle(request: Request): Promise<unknown> {
    switch (request.op) {
      case 'init': {
        this.direct = !!this.remote && request.direct === true;
        const line = () => new LinkDirection(request.profile);
        this.lines = { hostUp: line(), hostDown: line(), controllerUp: line(), controllerDown: line() };
        return null;
      }
      case 'agent-net-relay': {
        const relay = await startAgentNetRelay({ dataDir: await this.dataDir(request.dataDir, 'agent-net'), bootstrap: request.bootstrap, udpPort: 0,
          ...(this.direct ? { host: '0.0.0.0', udpHost: '0.0.0.0' } : {}) });
        this.closers.push(() => relay.close());
        return { url: relay.url, udpPort: relay.udpAddress?.port ?? null };
      }
      case 'v1-relay': {
        const dataDir = await this.dataDir(request.dataDir, 'v1');
        await initializeRelay({ ...request.init, dataDir });
        const relay = await startRelayServer({ dataDir, port: 0, ...(this.direct ? { host: '0.0.0.0' } : {}) });
        this.closers.push(() => relay.close());
        const port = Number(new URL(relay.localUrl).port);
        if (!this.remote) return { localUrl: relay.localUrl, port };
        if (this.direct) return { localUrl: `http://${this.address(port)}`, port };
        const admin = await startShapedProxy(port, new LinkDirection(ADMIN_LINE), new LinkDirection(ADMIN_LINE), this.listenHost);
        this.closers.push(() => admin.close());
        return { localUrl: `http://${this.address(admin.port)}`, port };
      }
      case 'tcp': {
        if (this.direct) return { host: `http://${this.address(request.relayPort)}`, controller: `http://${this.address(request.relayPort)}` };
        const lines = this.lines!;
        const secure = this.remote?.tls;
        const host = await startShapedProxy(request.relayPort, lines.hostUp, lines.hostDown, this.listenHost, secure);
        const controller = await startShapedProxy(request.relayPort, lines.controllerUp, lines.controllerDown, this.listenHost, secure);
        this.closers.push(() => host.close(), () => controller.close());
        const scheme = secure ? 'https' : 'http';
        return { host: `${scheme}://${this.address(host.port)}`, controller: `${scheme}://${this.address(controller.port)}` };
      }
      case 'udp': {
        if (this.direct) return { host: this.address(request.relayUdpPort), controller: this.address(request.relayUdpPort) };
        const lines = this.lines!;
        const host = await startUdpProxy(request.relayUdpPort, lines.hostUp, lines.hostDown, this.listenHost);
        const controller = await startUdpProxy(request.relayUdpPort, lines.controllerUp, lines.controllerDown, this.listenHost);
        this.closers.push(() => host.close(), () => controller.close());
        return { host: this.address(host.port), controller: this.address(controller.port) };
      }
      case 'meters': return this.snapshot();
      case 'close': await this.close(); return null;
    }
  }

  async close(): Promise<void> {
    clearInterval(this.push);
    for (const close of this.closers.splice(0).reverse()) { try { await close(); } catch { } }
  }
}

const answer = (network: Network, request: Request, reply: (message: unknown) => void) =>
  network.handle(request).then((result) => reply({ id: request.id, ok: true, result }), (error: unknown) => reply({ id: request.id, ok: false, error: String(error) }));

const listenAt = process.argv.indexOf('--listen');
if (listenAt >= 0) {
  const port = Number(process.argv[listenAt + 1]);
  const advertiseAt = process.argv.indexOf('--advertise');
  const advertise = advertiseAt >= 0 ? process.argv[advertiseAt + 1] : undefined;
  if (!Number.isInteger(port) || !advertise) throw new Error('usage: --listen <port> --advertise <address> [--tls-cert <pem> --tls-key <pem>]');
  const certAt = process.argv.indexOf('--tls-cert'), keyAt = process.argv.indexOf('--tls-key');
  const secure = certAt >= 0 && keyAt >= 0
    ? { cert: readFileSync(process.argv[certAt + 1], 'utf8'), key: readFileSync(process.argv[keyAt + 1], 'utf8') } : undefined;
  const server = net.createServer((control) => {
    control.setNoDelay(true);
    const reply = (message: unknown) => { if (!control.destroyed) control.write(JSON.stringify(message) + '\n'); };
    const network = new Network(reply, { advertise, ...(secure ? { tls: secure } : {}) });
    let buffered = '';
    control.on('data', (data) => {
      buffered += data.toString('utf8');
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
        if (line) void answer(network, JSON.parse(line) as Request, reply);
      }
    });
    control.on('error', () => undefined);
    control.on('close', () => { void network.close(); });
  });
  server.listen(port, '0.0.0.0', () => console.log(`bench network listening on 0.0.0.0:${port}, advertising ${advertise}${secure ? ' (tls)' : ''}`));
} else {
  const reply = (message: unknown) => process.send?.(message);
  const network = new Network(reply, null);
  process.on('message', (request: Request) => {
    void answer(network, request, reply).then(() => { if (request.op === 'close') setImmediate(() => process.exit(0)); });
  });
  process.on('disconnect', () => process.exit(0));
}
