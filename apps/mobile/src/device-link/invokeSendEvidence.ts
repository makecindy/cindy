export interface InvokeSendEvidence {
  readonly onRequestWritten: (() => void) | undefined;
  viaTransport<R>(run: () => Promise<R>): Promise<R>;
  failed(): void;
}

export function invokeSendEvidence(opts?: { onRequestWritten?: () => void; onNotSent?: () => void }): InvokeSendEvidence {
  let reported: 'written' | 'not-sent' | null = null;
  let holding = 0;
  const report = (kind: 'written' | 'not-sent') => {
    if (reported) return;
    reported = kind;
    if (kind === 'written') opts?.onRequestWritten?.();
    else opts?.onNotSent?.();
  };
  return {
    onRequestWritten: opts?.onRequestWritten || opts?.onNotSent ? () => report('written') : undefined,
    async viaTransport<R>(run: () => Promise<R>) {
      holding += 1;
      try { return await run(); } finally { holding -= 1; }
    },
    failed() { if (holding === 0) report('not-sent'); },
  };
}
