import assert from 'node:assert/strict';
import { mock } from 'node:test';
import * as lowlight from 'lowlight';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { VFile } from 'vfile';

let calls = 0;
let chars = 0;
mock.module('lowlight', { namedExports: {
  ...lowlight,
  createLowlight(...args) {
    const registry = lowlight.createLowlight(...args);
    const highlight = registry.highlight;
    registry.highlight = (language, value, options) => {
      calls++;
      chars += value.length;
      return highlight(language, value, options);
    };
    return registry;
  },
} });

const { rehypeHighlightShared, rehypeHighlightStreaming } = await import(
  '../src/renderer/components/chat/rehypeHighlightShared.ts'
);
const mode = process.argv[2];
assert.ok(['before', 'after'].includes(mode));
const processor = unified().use(remarkParse).use(remarkRehype)
  .use(mode === 'before' ? rehypeHighlightShared : rehypeHighlightStreaming);
function replay(source) {
  const file = new VFile(source);
  processor.runSync(processor.parse(file), file);
}
replay('~~~js\nconst warmup = 1;');
for (const size of [4, 16, 64, 256, 'short code', 'short prose']) {
  const chunk = ('const sample = ' + size + '; //').padEnd(1023, 'x') + '\n';
  calls = chars = 0;
  const increments = typeof size === 'number' ? size : 16;
  const start = performance.now();
  for (let frame = 1; frame <= increments; frame++) {
    if (size === 'short prose') replay('word '.repeat(frame));
    else if (size === 'short code') replay('~~~js\nconst short = ' + '1'.repeat(frame) + ';');
    else replay('~~~js\n' + chunk.repeat(frame));
  }
  if (typeof size === 'number') replay('~~~js\n' + chunk.repeat(size) + '~~~');
  const ms = performance.now() - start;
  const frames = increments + Number(typeof size === 'number');
  if (typeof size === 'number') {
    const eager = mode === 'before' ? size : Math.min(size, 7);
    const closingMiss = size > 64 || eager < size;
    assert.equal(calls, eager + Number(closingMiss));
    assert.equal(chars, (eager * (eager + 1) / 2 + (closingMiss ? size : 0)) * 1024);
  } else {
    assert.equal(calls, size === 'short code' ? increments : 0);
  }
  console.log(JSON.stringify({ size, mode, frames, calls, chars, ms: +ms.toFixed(2) }));
}
