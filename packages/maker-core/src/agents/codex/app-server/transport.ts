export type LineHandler = (line: string) => void;

export interface BoundedLineReader {
  readBoundedLines(
    handler: (line: string, originalLength?: number) => void,
    limit: { maxLength: number; peekChars: number },
  ): void;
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

  onLine(handler: LineHandler): () => void;

  onStderr?(handler: StderrHandler): () => void;

  onClose(handler: CloseHandler): () => void;

  close(reason?: string): Promise<void>;
}
