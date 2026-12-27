import { randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import {
  WEB_TUNNEL_MAX_CHUNK_BYTES,
  parseSshTunnelOpenReply,
  parseSshTunnelReadReply,
  parseSshTunnelWriteReply,
  webTunnelErrorCode,
  type WebTunnelRequest,
} from '@cindy/device-link';

const LIMIT_RETRIES = 6;
const LIMIT_RETRY_MS = 250;

export type WebTunnelCall = (request: WebTunnelRequest) => Promise<unknown>;

export class TunnelSocket extends Duplex {
  readonly tunnelId = randomBytes(18).toString('base64url');
  timeout = 0;
  private opened = false;
  private reading = false;
  private offset = 0;
  private seq = 0;

  constructor(
    private readonly call: WebTunnelCall,
    private readonly grantId: string,
    private readonly onBytes: () => void,
  ) {
    super({ allowHalfOpen: false });
  }

  override _construct(callback: (error?: Error | null) => void): void {
    this.open().then(() => callback(), callback);
  }

  override _read(): void {
    if (this.reading) return;
    this.reading = true;
    void this.pull().finally(() => { this.reading = false; });
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.send(chunk).then(() => callback(), callback);
  }

  override _writev(chunks: Array<{ chunk: Buffer }>, callback: (error?: Error | null) => void): void {
    this.send(Buffer.concat(chunks.map(({ chunk }) => chunk))).then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.opened) void this.call({ action: 'close', tunnelId: this.tunnelId }).catch(() => undefined);
    callback(error);
  }

  setKeepAlive(): this { return this; }
  setNoDelay(): this { return this; }
  setTimeout(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }

  private async open(): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const reply = await this.call({ action: 'open', grantId: this.grantId, tunnelId: this.tunnelId });
        if (!parseSshTunnelOpenReply(reply, this.tunnelId)) throw new Error('unexpected open reply');
        this.opened = true;
        if (this.destroyed) void this.call({ action: 'close', tunnelId: this.tunnelId }).catch(() => undefined);
        return;
      } catch (error) {
        const full = webTunnelErrorCode(error instanceof Error ? error.message : '') === 'WEB_TUNNEL_LIMIT';
        if (!full || attempt >= LIMIT_RETRIES || this.destroyed) throw error;
        await new Promise((resolve) => { setTimeout(resolve, LIMIT_RETRY_MS * (attempt + 1)); });
      }
    }
  }

  private async pull(): Promise<void> {
    try {
      while (!this.destroyed) {
        const reply = parseSshTunnelReadReply(
          await this.call({ action: 'read', tunnelId: this.tunnelId, offset: this.offset }), this.offset);
        if (this.destroyed) return;
        if (!reply) throw new Error('unexpected read reply');
        const bytes = Buffer.from(reply.data, 'base64');
        this.offset += bytes.length;
        if (bytes.length) this.onBytes();
        const more = bytes.length ? this.push(bytes) : true;
        if (reply.eof) {
          this.push(null);
          return;
        }
        if (!more) return;
      }
    } catch (error) {
      this.destroy(error instanceof Error ? error : new Error('tunnel read failed'));
    }
  }

  private async send(data: Buffer): Promise<void> {
    for (let at = 0; at < data.length; at += WEB_TUNNEL_MAX_CHUNK_BYTES) {
      const chunk = data.subarray(at, at + WEB_TUNNEL_MAX_CHUNK_BYTES);
      const reply = await this.call({ action: 'write', tunnelId: this.tunnelId, seq: this.seq, data: chunk.toString('base64') });
      if (!parseSshTunnelWriteReply(reply, this.seq)) throw new Error('unexpected write reply');
      this.seq += 1;
      this.onBytes();
    }
  }
}
