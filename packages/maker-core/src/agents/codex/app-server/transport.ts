export type LineHandler = (line: string) => void;

export interface BoundedLineReader {
  readBoundedLines(
    handler: (line: string, originalBytes?: number) => void,
    limit: { maxBytes: number; peekChars: number },
  ): void;
}

export type StderrHandler = (line: string) => void;

export interface TransportCloseInfo {
  reason: string;
  reconnectable?: boolean;
}

export type CloseHandler = (info: TransportCloseInfo) => void;

export interface Transport {
  reconnect?(signal: AbortSignal): Promise<Transport>;
  sampleResumeStack?(): Promise<string[]>;
  nativeSqliteInitializationFailed?(): boolean;
  writeLine(line: string): Promise<void>;

  onLine(handler: LineHandler): () => void;

  onStderr?(handler: StderrHandler): () => void;

  onClose(handler: CloseHandler): () => void;

  close(reason?: string): Promise<void>;
}
