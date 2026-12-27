import type { Effort } from '../../types/common.js';

export interface AcpByokModelEffort {
  read(): { efforts: readonly Effort[]; effort: Effort | null };
  set(effort: Effort): boolean;
}

export interface AcpTransportClosed {
  reason: 'peer-exited' | 'closed-by-client' | 'protocol-error';
  detail?: string;
  hostStopReason?: 'plugin-update' | 'byok-model-relay-revoked';
  byokBindingRemoved?: true;
  startupFailure?: 'shared-service-timeout';
}

export interface AcpLineTransport {
  setSessionOpening?(opening: boolean): void;
  byokModelEffort?: AcpByokModelEffort;
  write(line: string): void;
  onLine(listener: (line: string) => void): () => void;
  onClose(listener: (info: AcpTransportClosed) => void): () => void;
  exited?: Promise<void>;
  close(): Promise<void>;
}

export const ACP_DEFAULT_MAX_LINE_CHARS = 32 * 1024 * 1024;

export class AcpLineTooLongError extends Error {
  constructor(readonly limit: number) {
    super(`ACP message exceeded ${limit} characters`);
    this.name = 'AcpLineTooLongError';
  }
}

export class AcpLineDecoder {
  private buffer = '';
  private pendingParts: string[] = [];
  private pendingChars = 0;
  private readonly decoder = new TextDecoder('utf-8');

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly maxLineChars = ACP_DEFAULT_MAX_LINE_CHARS,
  ) {}

  push(chunk: string | Uint8Array): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    if (!text.includes('\n') && this.buffer.length + this.pendingChars + text.length <= this.maxLineChars) {
      if (text.length > 0) {
        this.pendingParts.push(text);
        this.pendingChars += text.length;
      }
      return;
    }
    this.buffer = this.takePending(text);
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.emit(line);
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > this.maxLineChars) {
      this.buffer = '';
      throw new AcpLineTooLongError(this.maxLineChars);
    }
  }

  flush(): void {
    const rest = this.takePending(this.decoder.decode());
    this.buffer = '';
    this.emit(rest);
  }

  private takePending(text: string): string {
    if (this.pendingParts.length === 0) return this.buffer + text;
    const joined = `${this.buffer}${this.pendingParts.join('')}${text}`;
    this.pendingParts = [];
    this.pendingChars = 0;
    return joined;
  }

  private emit(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim().length > 0) this.onLine(line);
  }
}
