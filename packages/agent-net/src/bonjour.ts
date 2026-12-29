import Bonjour, { type Service, type Browser } from 'bonjour-service';
import { randomBytes } from 'node:crypto';
import type { LanDiscovery } from './lan.js';
export class BonjourDiscovery {
  private bonjour: Bonjour | null = null;
  private service: Service | null = null;
  private browser: Browser | null = null;
  private closed = false;
  private stopping = false;
  private pendingPort: number | null = null;
  private startup?: ReturnType<typeof setTimeout>;
  private readonly name = 'cindy-' + randomBytes(12).toString('hex');
  constructor(private readonly lan: LanDiscovery) {}
  private start(): void {
    if (this.bonjour || this.closed) return;
    try {
      const bonjour = this.bonjour = new Bonjour({}, () => this.close());
      const receive = (service: Service) => {
        if (this.closed || !service.txt || !service.addresses || Object.keys(service.txt).length > 8) return;
        const parts: string[] = [];
        for (let i = 0; i < 8 && service.txt['b' + i] !== undefined; i++) {
          const value = service.txt['b' + i];
          if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) return;
          parts.push(value);
        }
        const bytes = Buffer.from(parts.join(''), 'base64url');
        if (!bytes.length || bytes.length > 1024) return;
        try { if (JSON.parse(bytes.toString('utf8')).port !== service.port) return; } catch { return; }
        for (const address of service.addresses.slice(0, 16)) this.lan.receive(bytes, address);
      };
      this.browser = bonjour.find({ type: 'cindy-agentnet', protocol: 'udp', passive: true }, receive);
      this.browser.on('txt-update', receive);
      this.browser.on('srv-update', receive);
    } catch { this.close(); }
  }
  publish(port: number): void {
    const initial = !this.bonjour;
    this.start();
    if (!this.bonjour || this.closed) return;
    this.pendingPort = port;
    if (initial) {
      this.startup = setTimeout(() => {
        this.startup = undefined;
        this.reconcile();
      }, Math.floor(Math.random() * 500));
      this.startup.unref();
      return;
    }
    if (this.startup) return;
    this.reconcile();
  }
  withdraw(): void {
    clearTimeout(this.startup);
    this.startup = undefined;
    this.pendingPort = null;
    this.reconcile();
  }
  private reconcile(): void {
    if (this.stopping || !this.bonjour) return;
    const previous = this.service;
    if (previous) {
      this.service = null;
      this.stopping = true;
      previous.destroyed = true;
      previous.stop(() => {
        this.stopping = false;
        this.reconcile();
      });
      return;
    }
    if (this.closed) {
      this.bonjour.destroy();
      this.bonjour = null;
      return;
    }
    const port = this.pendingPort;
    if (port === null) return;
    this.pendingPort = null;
    try {
      const text = Buffer.from(this.lan.beacon()).toString('base64url'), txt: Record<string, string> = {};
      for (let i = 0; i * 200 < text.length; i++) txt['b' + i] = text.slice(i * 200, (i + 1) * 200);
      const service = this.service = this.bonjour.publish({ name: this.name, host: this.name + '.local',
        type: 'cindy-agentnet', protocol: 'udp', port, txt, probe: false, disableIPv6: true });
      service.on('error', () => this.close());
    } catch { this.close(); }
  }
  close(): void {
    if (this.closed) return; this.closed = true;
    this.browser?.stop(); this.browser = null;
    this.withdraw();
  }
}
