import dgram from 'node:dgram';
import nodeModule from 'node:module';
import type { NativeEnginePort } from './nativeTransport.js';

export interface NodeNativeBinding {
  create(options: string, wakePort: number): number;
  command(handle: number, input: string): string;
  io(handle: number, input: Uint8Array): Uint8Array;
  ready(handle: number): boolean;
  wakeSource(handle: number): number;
  destroy(handle: number): void;
}
export interface NodeNativeEngineOptions {
  keys?: { transport: string; signing: string };
  seed?: string;
  context?: string;
  deviceId: string;
  legacySigning?: boolean;
  udp?: boolean;
  enhancedTransport?: boolean;
}

export function loadNodeNativeBinding(file: string): NodeNativeBinding {
  const binding = nodeModule.createRequire(file)(file) as Partial<NodeNativeBinding>;
  if (['create', 'command', 'io', 'ready', 'wakeSource', 'destroy'].some(name => typeof (binding as Record<string, unknown>)?.[name] !== 'function')) {
    throw new Error('AGENT_NET_NATIVE_BINDING_INVALID');
  }
  return binding as NodeNativeBinding;
}

const EMPTY = new Uint8Array(0);

export class NodeNativeEngine implements NativeEnginePort {
  private destroyed = false;
  private work = false;
  private readonly waiters = new Set<(work: boolean) => void>();

  private constructor(private readonly native: NodeNativeBinding, private readonly handle: number, private readonly wake: dgram.Socket) {
    const source = native.wakeSource(handle);
    wake.on('message', (_bytes, from) => { if (from.port === source && from.address === '127.0.0.1') this.signal(); });
  }
  static async create(binding: NodeNativeBinding, options: NodeNativeEngineOptions): Promise<NodeNativeEngine> {
    const wake = dgram.createSocket('udp4');
    try {
      await new Promise<void>((resolve, reject) => { wake.once('error', reject); wake.bind(0, '127.0.0.1', () => { wake.off('error', reject); resolve(); }); });
      wake.unref();
      wake.on('error', () => undefined);
      return new NodeNativeEngine(binding, binding.create(JSON.stringify(options), wake.address().port), wake);
    } catch (error) { wake.close(); throw error; }
  }

  async command<T = unknown>(command: Record<string, unknown>): Promise<T> {
    if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
    const response = JSON.parse(this.native.command(this.handle, JSON.stringify(command))) as { ok: boolean; value?: T; code?: string };
    if (!response.ok) throw new Error(response.code || 'AGENT_NET_NATIVE_COMMAND_FAILED');
    return response.value as T;
  }
  wait = (maxMs: number): Promise<boolean> => {
    if (this.destroyed) return Promise.reject(new Error('AGENT_NET_ENGINE_CLOSED'));
    if (this.work || this.native.ready(this.handle)) { this.work = false; return Promise.resolve(true); }
    return new Promise((resolve) => {
      const done = (work: boolean) => { clearTimeout(timer); this.waiters.delete(done); resolve(work); };
      const timer = setTimeout(() => done(false), Math.max(1, maxMs));
      this.waiters.add(done);
    });
  };
  io = async (input: Uint8Array, waitMs = 0, kick = false): Promise<Uint8Array> => {
    if (waitMs > 0 && !(await this.wait(waitMs))) return EMPTY;
    if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
    const output = this.native.io(this.handle, input);
    if (kick && this.native.ready(this.handle)) this.signal();
    return output;
  };
  kick = (): void => { this.signal(); };
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.native.destroy(this.handle);
    this.wake.close();
    for (const done of [...this.waiters]) done(false);
  }
  private signal(): void {
    if (this.destroyed) return;
    if (!this.waiters.size) { this.work = true; return; }
    this.work = false;
    for (const done of [...this.waiters]) done(true);
  }
}
