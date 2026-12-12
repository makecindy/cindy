import type { NativeEnginePort } from '@cindy/agent-net/portable';
import { agentNetNative } from '../../modules/cindy-agent-net/src';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

export interface NativeAgentNetIdentity {
  deviceId: string;
  signingKey: string;
  transportKey: string;
  udpPort: number | null;
}
export interface NativeAgentNetOptions {
  seed: string;
  context: string;
  deviceId: string;
  legacySigning?: boolean;
  udp?: boolean;
  enhancedTransport?: boolean;
}
export class MobileAgentNetEngine implements NativeEnginePort {
  private destroyed = false;
  private unsubscribe: (() => void) | null = null;
  get isDestroyed(): boolean { return this.destroyed; }
  private constructor(
    private readonly handle: string,
    readonly identity: NativeAgentNetIdentity,
    readonly assertCurrent: () => void,
  ) {}

  static available(): boolean { return agentNetNative !== null; }
  static supportsLocalIpAddresses(): boolean { return typeof agentNetNative?.localIpAddresses === 'function'; }
  static async localIpAddresses(): Promise<string[] | null> {
    if (typeof agentNetNative?.localIpAddresses !== 'function') return null;
    return agentNetNative.localIpAddresses();
  }
  static supportsResolveHost(): boolean { return typeof agentNetNative?.resolveHost === 'function'; }
  static async resolveHost(host: string): Promise<string | null> {
    if (typeof agentNetNative?.resolveHost !== 'function') return null;
    return agentNetNative.resolveHost(host);
  }
  static supportsSha256File(): boolean { return typeof agentNetNative?.sha256File === 'function'; }
  static async sha256File(uri: string, expectedSize: number): Promise<{ sha256: string; bytesRead: number } | null> {
    if (typeof agentNetNative?.sha256File !== 'function') return null;
    return agentNetNative.sha256File(uri, expectedSize);
  }
  static supportsSha256Bytes(): boolean { return typeof agentNetNative?.sha256Bytes === 'function'; }
  static async sha256Bytes(data: Uint8Array): Promise<Uint8Array | null> {
    if (typeof agentNetNative?.sha256Bytes !== 'function') return null;
    const output: Uint8Array | ArrayBuffer = await agentNetNative.sha256Bytes(data);
    return output instanceof Uint8Array ? output : new Uint8Array(output);
  }
  static supportsMd5Bytes(): boolean { return typeof agentNetNative?.md5Bytes === 'function'; }
  static async md5Bytes(data: Uint8Array): Promise<Uint8Array | null> {
    if (typeof agentNetNative?.md5Bytes !== 'function') return null;
    const output: Uint8Array | ArrayBuffer = await agentNetNative.md5Bytes(data);
    return output instanceof Uint8Array ? output : new Uint8Array(output);
  }
  static async create(options: NativeAgentNetOptions, routeGuard: () => void): Promise<MobileAgentNetEngine> {
    if (!agentNetNative) throw new Error('AGENT_NET_NATIVE_BINARY_REQUIRED');
    const owner = getMobileAuthOwner();
    const guard = () => {
      if (!owner.accountId || !isMobileAuthOwnerCurrent(owner)) throw new Error('AGENT_NET_OWNER_CHANGED');
      routeGuard();
    };
    guard();
    const handle = await agentNetNative.create(JSON.stringify(options));
    let value: MobileAgentNetEngine | null = null;
    try {
      guard();
      const response = JSON.parse(await agentNetNative.command(handle, '{"op":"identity"}')) as {
        ok: boolean; value?: NativeAgentNetIdentity;
      };
      guard();
      if (!response.ok || !response.value || response.value.deviceId !== options.deviceId) throw new Error('AGENT_NET_NATIVE_IDENTITY_MISMATCH');
      value = new MobileAgentNetEngine(handle, response.value, guard);
      value.unsubscribe = subscribeMobileAuthOwner(() => {
        try { guard(); } catch { void value?.destroy(); }
      });
      return value;
    } catch (error) { await agentNetNative.destroy(handle).catch(() => undefined); throw error; }
  }
  async command<T = unknown>(command: Record<string, unknown>): Promise<T> {
    if (this.destroyed || !agentNetNative) throw new Error('AGENT_NET_ENGINE_CLOSED');
    this.assertCurrent();
    const result = await agentNetNative.command(this.handle, JSON.stringify(command));
    try { this.assertCurrent(); }
    catch (error) { void this.destroy(); throw error; }
    if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
    const response = JSON.parse(result) as { ok: boolean; value?: T; code?: string };
    if (!response.ok) throw new Error(response.code || 'AGENT_NET_NATIVE_COMMAND_FAILED');
    return response.value as T;
  }
  wait = agentNetNative?.wait ? async (maxMs: number): Promise<boolean> => {
    if (this.destroyed || !agentNetNative?.wait) throw new Error('AGENT_NET_ENGINE_CLOSED');
    return agentNetNative.wait(this.handle, maxMs);
  } : undefined;
  io = agentNetNative?.io ? async (input: Uint8Array, waitMs = 0, kick = false): Promise<Uint8Array> => {
    if (this.destroyed || !agentNetNative?.io) throw new Error('AGENT_NET_ENGINE_CLOSED');
    this.assertCurrent();
    const output: Uint8Array | ArrayBuffer = await agentNetNative.io(this.handle, input, waitMs, kick);
    try { this.assertCurrent(); }
    catch (error) { void this.destroy(); throw error; }
    if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
    return output instanceof Uint8Array ? output : new Uint8Array(output);
  } : undefined;
  mediaEncryptBytes = typeof agentNetNative?.mediaEncryptBytes === 'function'
    ? async (sessionId: number, plain: Uint8Array): Promise<Uint8Array> => {
      if (this.destroyed || typeof agentNetNative?.mediaEncryptBytes !== 'function') throw new Error('AGENT_NET_ENGINE_CLOSED');
      this.assertCurrent();
      const output: Uint8Array | ArrayBuffer = await agentNetNative.mediaEncryptBytes(this.handle, sessionId, plain);
      try { this.assertCurrent(); }
      catch (error) { void this.destroy(); throw error; }
      if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
      return output instanceof Uint8Array ? output : new Uint8Array(output);
    }
    : undefined;
  mediaEncryptFileChunk = typeof agentNetNative?.mediaEncryptFileChunk === 'function'
    ? async (sessionId: number, fileUri: string, offset: number, length: number): Promise<Uint8Array> => {
      if (this.destroyed || typeof agentNetNative?.mediaEncryptFileChunk !== 'function') throw new Error('AGENT_NET_ENGINE_CLOSED');
      this.assertCurrent();
      const output: Uint8Array | ArrayBuffer = await agentNetNative.mediaEncryptFileChunk(this.handle, sessionId, fileUri, offset, length);
      try { this.assertCurrent(); }
      catch (error) { void this.destroy(); throw error; }
      if (this.destroyed) throw new Error('AGENT_NET_ENGINE_CLOSED');
      return output instanceof Uint8Array ? output : new Uint8Array(output);
    }
    : undefined;
  kick = agentNetNative?.kick ? (): void => {
    if (!this.destroyed) agentNetNative?.kick?.(this.handle);
  } : undefined;
  sign(text: string): Promise<string> { return this.command({ op: 'sign', text }); }
  random(): Promise<string> { return this.command({ op: 'random' }); }
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsubscribe?.(); this.unsubscribe = null;
    await agentNetNative?.destroy(this.handle).catch(() => undefined);
  }
}
