export function nodeWebstorageEnabled(globalObject = globalThis) {
  return typeof globalObject.localStorage !== 'undefined';
}
