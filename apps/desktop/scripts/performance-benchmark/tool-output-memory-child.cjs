/* global process, setInterval, global */
// Test-only synthetic tool host. It never reads user files or uses the network.
let held = null;
const timer = setInterval(() => {
  const memory = process.memoryUsage();
  process.send?.({ type: 'rss', bytes: memory.rss, heapUsedBytes: memory.heapUsed });
}, 100);
timer.unref();
process.on('message', (message) => {
  if (message?.type === 'deliver' && [65_536, 1_048_576, 4_194_304].includes(message.bytes)) {
    held = 'x'.repeat(message.bytes);
    process.send?.({ type: 'result', bytes: message.bytes, text: held });
  } else if (message?.type === 'clear') {
    held = null;
    process.send?.({ type: 'cleared' });
  } else if (message?.type === 'gc') {
    if (typeof global.gc === 'function') global.gc();
    const memory = process.memoryUsage();
    process.send?.({ type: 'gc', rssBytes: memory.rss, heapUsedBytes: memory.heapUsed });
  }
});
