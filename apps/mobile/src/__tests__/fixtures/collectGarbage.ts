import { setImmediate as nextTurn } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createElement } from 'react';

export const treesThatReplaceAClosedPage = [null, createElement('i'), createElement('b')];

let gc = (globalThis as { gc?: () => void }).gc;

export async function collectGarbage(): Promise<void> {
  if (!gc) {
    v8.setFlagsFromString('--expose-gc');
    gc = vm.runInNewContext('gc') as () => void;
  }
  for (let pass = 0; pass < 2; pass += 1) {
    await nextTurn();
    gc();
  }
}

export function countAlive(refs: readonly WeakRef<object>[]): number {
  return refs.filter((ref) => ref.deref() !== undefined).length;
}
