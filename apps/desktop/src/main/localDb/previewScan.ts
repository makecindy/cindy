import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';

export async function scanPreviewRows<Row, Result = void>(
  rows: readonly Row[],
  operation: string,
  assertCurrent: (() => void) | undefined,
  visit: (row: Row) => Result | undefined,
): Promise<Result | undefined> {
  if (!rows.length) return;
  markMainLoopOperation(operation);
  let sliceStart = performance.now();
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && (i % 64 === 0 || performance.now() - sliceStart >= 16)) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assertCurrent?.();
      markMainLoopOperation(operation);
      sliceStart = performance.now();
    }
    const result = visit(rows[i]!);
    if (result !== undefined) return result;
  }
}
