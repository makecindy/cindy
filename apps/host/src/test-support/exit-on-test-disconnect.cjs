// Loaded before tsx so even a source-mode Host waiting to start is tied to its test process.
const { isMainThread } = require('node:worker_threads');
if (isMainThread) {
  process.once('disconnect', () => process.exit(1));
  if (!process.connected) process.exit(1);
  process.channel.unref();
}
