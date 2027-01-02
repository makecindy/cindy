import { compactSessionToolResults } from '../../../desktop/src/main/localDb/toolResultCompactionCore.js';

export function compactHostToolResults(
  input: Parameters<typeof compactSessionToolResults>[0],
  captureWrite: () => () => void,
): Promise<void> {
  let assertWrite: (() => void) | undefined;
  return compactSessionToolResults({
    ...input,
    assertCurrent() {
      assertWrite ??= captureWrite();
      assertWrite();
      input.assertCurrent?.();
    },
  });
}
