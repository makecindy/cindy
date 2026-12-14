export type LineHandler = (line: string) => void;

export interface LineLimit {
  maxBytes: number;
  peekChars: number;
  onOversized(head: string, tail: string, bytes: number): void;
}

export type StderrHandler = (line: string) => void;

export interface TransportCloseInfo {
  reason: string;
}

export type CloseHandler = (info: TransportCloseInfo) => void;

export interface Transport {
  sampleResumeStack?(): Promise<string[]>;
  nativeSqliteInitializationFailed?(): boolean;
  writeLine(line: string): Promise<void>;

  onLine(handler: LineHandler, limit?: LineLimit): () => void;

  onStderr?(handler: StderrHandler): () => void;

  onClose(handler: CloseHandler): () => void;

  close(reason?: string): Promise<void>;
}
