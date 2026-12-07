export type LineHandler = (line: string) => void;

export type StderrHandler = (line: string) => void;

export interface TransportCloseInfo {
  reason: string;
  /** An SSH stream ended without a remote process exit or a WebSocket close frame. */
  reconnectable?: boolean;
}

export type CloseHandler = (info: TransportCloseInfo) => void;

export interface Transport {
  /** Restore the path to the same daemon without starting or replacing it. */
  reconnect?(signal: AbortSignal): Promise<Transport>;
  sampleResumeStack?(): Promise<string[]>;
  nativeSqliteInitializationFailed?(): boolean;
  writeLine(line: string): Promise<void>;

  onLine(handler: LineHandler): () => void;

  onStderr?(handler: StderrHandler): () => void;

  onClose(handler: CloseHandler): () => void;

  close(reason?: string): Promise<void>;
}
