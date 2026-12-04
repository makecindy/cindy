import type { Plugin } from 'unified';
import { continuousCollectionEnabled, recordContinuousCollection } from './continuousCollection';
/** Instrument the actual unified parser, without a second parse or retaining source. */
export function createMarkdownCollectionProbe(operationId: string | undefined, rangeStart: number,
  length: number, animation: boolean, wholeDocument: boolean, terminal = false) {
  let parsedAt: number | undefined;
  const values = { operationId, rangeStart, rangeEnd: rangeStart + length, animation, wholeDocument, terminal };
  const plugin: Plugin = function () {
    const parser = this.parser;
    if (parser) this.parser = (document, file) => {
      parsedAt = undefined;
      if (!continuousCollectionEnabled('D11','desktop.stream')) return parser(document, file);
      const start = performance.now();
      try {
        const result = parser(document, file);
        parsedAt = performance.now();
        return result;
      } finally { recordContinuousCollection('stream.parse', { ...values, durationMs: performance.now()-start }); }
    };
  };
  return { plugin, commit() {
    if (parsedAt === undefined) return;
    const completedParseAt = parsedAt;
    parsedAt = undefined; // Consume once: replayed layout effects are not new commits.
    recordContinuousCollection('stream.commit', { ...values, durationMs: performance.now()-completedParseAt });
  } };
}
