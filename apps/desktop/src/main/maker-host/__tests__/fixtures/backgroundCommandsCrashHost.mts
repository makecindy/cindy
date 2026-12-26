import { createBackgroundCommandService } from '../../background-commands.js';

const [logDir, script] = process.argv.slice(2);
const hostLifetime = setInterval(() => {}, 1_000);
const service = createBackgroundCommandService({
  resolveLogDir: () => logDir,
  enqueueReport: async () => { throw new Error('crash fixture must not deliver a result before host termination'); },
  startGraceMs: 50,
  logger: console,
});
const result = await service.start({ sessionId: 'crashed-background-task', program: { command: process.execPath, args: [script] }, cwd: logDir });
process.send?.(result);
if (!result.ok) {
  clearInterval(hostLifetime);
  process.exitCode = 1;
}
